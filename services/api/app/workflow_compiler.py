"""Compile validated text workflows into an executable LangGraph DAG."""

import json
import time
from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from typing import TypedDict

from langgraph.checkpoint.base import BaseCheckpointSaver
from langgraph.errors import GraphInterrupt
from langgraph.graph import END, START, StateGraph
from langgraph.graph.state import CompiledStateGraph
from langgraph.runtime import get_runtime

from app.errors import APIError
from app.workflow_definition import Definition, Edge, Node, validate
from app.workflow_pure_timeout import confirmed_pure_timeout

node_execution_id: ContextVar[str | None] = ContextVar("workflow_node_execution_id", default=None)


class State(TypedDict):
    input: str
    values: dict[str, str]
    output: str
    route: bool
    failed: bool
    last_output: str


class WorkflowNodeFailed(RuntimeError):
    def __init__(self, node_id: str) -> None:
        self.node_id = node_id
        super().__init__(f"节点 {node_id} 执行失败")


def condition(node: Node, value: str) -> bool:
    operator = node.parameters["operator"]
    expected = node.parameters.get("value", "")
    return {
        "equals": lambda: value == expected,
        "not_equals": lambda: value != expected,
        "contains": lambda: expected in value,
        "not_empty": lambda: bool(value.strip()),
        "starts_with": lambda: value.startswith(expected),
    }[operator]()


def compile_workflow(
    definition: Definition,
    execute: Callable[[Node, str, dict[str, str]], Awaitable[str]],
    observe: Callable[[dict], Awaitable[None]],
    *,
    checkpointer: BaseCheckpointSaver | None = None,
    before_node: Callable[[Node], Awaitable[None]] | None = None,
) -> CompiledStateGraph:
    """Compile single-path DAGs; bounded composition is an explicit runtime node."""
    validate(definition)
    graph = StateGraph(State)

    def target(identifier: str) -> str:
        return "__work_pause__" + identifier if before_node else identifier

    async def record_edge(node: Node, edge: Edge) -> None:
        await observe({"event": "edge.taken", "node_id": node.id, "kind": node.kind,
                       "execution_id": get_runtime().execution_info.task_id, "edge": edge.model_dump()})

    def dispatch(node: Node, state_key: str, cases: dict[bool, Edge]):
        async def route(state: State) -> bool:
            selected = state[state_key]
            await record_edge(node, cases[selected])
            return selected

        return route

    def boundary(node: Node):
        async def invoke(state: State) -> dict:
            await before_node(node)
            return {}

        return invoke

    def action(node: Node, outgoing: list[Edge]):
        async def invoke(state: State) -> dict:
            source = (
                state["last_output"]
                if node.kind == "end" and node.parameters.get("use_previous")
                else state["input"]
                if node.input == "input"
                else state["values"][node.input]
            )
            started = time.monotonic()
            handled = False
            execution_id = get_runtime().execution_info.task_id
            step = {"execution_id": execution_id, "node_id": node.id, "kind": node.kind}
            await observe({"event": "node.started", **step, "input": source})
            token = node_execution_id.set(execution_id)
            try:
                if node.kind == "start":
                    output = state["input"]
                elif node.kind == "end":
                    output = source
                elif node.kind == "condition":
                    output = "true" if condition(node, source) else "false"
                else:
                    output = await execute(node, source, {"input": state["input"], **state["values"]})
                if not isinstance(output, str) or len(output) > 40000:
                    raise ValueError("Node output exceeds text budget")
            except GraphInterrupt:
                raise
            except Exception as error:
                await observe(
                    {
                        "event": "node.failed",
                        **step,
                        "error_code": error.code if isinstance(error, APIError) else "NODE_EXECUTION_FAILED",
                        "duration_ms": round((time.monotonic() - started) * 1000),
                    }
                )
                deterministic = node.kind == "transform" and isinstance(
                    error, (ValueError, KeyError, IndexError, TypeError)
                )
                known = isinstance(error, APIError) and (
                    (node.kind == "transform" and confirmed_pure_timeout(error, node))
                    or
                    (
                        node.kind == "iteration"
                        and error.code in {"WORKFLOW_ITERATION_INPUT", "WORKFLOW_ITERATION_LIMIT"}
                    )
                    or (node.kind == "loop" and error.code == "WORKFLOW_LOOP_LIMIT")
                )
                has_handler = any(edge.case == "error" for edge in outgoing)
                if not ((deterministic or known) and has_handler):
                    raise WorkflowNodeFailed(node.id) from error
                output, handled = (
                    json.dumps({"error_code": error.code}) if known else '{"error_code":"TRANSFORM_FAILED"}',
                    True,
                )
            finally:
                node_execution_id.reset(token)
            await observe(
                {
                    "event": "node.handled" if handled else "node.completed",
                    **step,
                    "output": output,
                    "duration_ms": round((time.monotonic() - started) * 1000),
                }
            )
            if len(outgoing) == 1:
                await record_edge(node, outgoing[0])
            return {
                "values": {**state["values"], node.id: output},
                "failed": handled,
                "last_output": output,
                **({"route": output == "true"} if node.kind == "condition" else {}),
                **({"output": output} if node.kind == "end" else {}),
            }

        return invoke

    for node in definition.nodes:
        graph.add_node(node.id, action(node, [edge for edge in definition.edges if edge.source == node.id]))
        if before_node:
            # A pause and a code approval must not share one node's positional interrupt values.
            graph.add_node(target(node.id), boundary(node))
            graph.add_edge(target(node.id), node.id)
    start = next(node.id for node in definition.nodes if node.kind == "start")
    graph.add_edge(START, target(start))
    for node in definition.nodes:
        outgoing = [edge for edge in definition.edges if edge.source == node.id]
        if node.kind == "end":
            graph.add_edge(node.id, END)
        elif node.kind == "condition":
            cases = {edge.case == "true": edge for edge in outgoing}
            graph.add_conditional_edges(
                node.id, dispatch(node, "route", cases), {key: target(edge.target) for key, edge in cases.items()},
            )
        elif any(edge.case == "error" for edge in outgoing):
            cases = {edge.case == "error": edge for edge in outgoing}
            graph.add_conditional_edges(
                node.id, dispatch(node, "failed", cases), {key: target(edge.target) for key, edge in cases.items()},
            )
        else:
            graph.add_edge(node.id, target(outgoing[0].target))
    return graph.compile(checkpointer=checkpointer)
