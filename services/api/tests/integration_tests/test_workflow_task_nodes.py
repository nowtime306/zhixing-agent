"""Exercise the node types through owned workflow runs and durable decisions."""

import asyncio
from uuid import uuid4

import pytest
from langgraph.types import Command
from test_api import DATABASE, ORIGIN, add_user, run_async
from test_api import client as client
from test_workflow_composition import create, definition, publish, run
from test_workflow_tasks import enable, start

from app.permissions import require_account
from app.work_engine import WorkEngine
from app.work_worker import WorkPaused, WorkWorker
from app.workflow_runtime import WorkflowRuntime
from app.workflow_work import WorkWorkflow, binding


@pytest.mark.parametrize("mode", ["complete", "timeout", "reject"])
def test_clarify_resumes_once_and_long_task_reports_progress(client, monkeypatch, mode):
    connection, app = client
    enable(connection, app)
    _, child_version = publish(connection, definition())
    parent = definition("clarify", prompt="要转换哪段文字？")
    parent["execution"] = "work"
    parent["nodes"].insert(2, {
        "id": "long", "kind": "long_task", "input": "action",
        "parameters": {"version_id": child_version, "timeout": 1 if mode == "timeout" else 30},
    })
    parent["nodes"][-1]["input"] = "long"
    parent["edges"][-1:] = [{"source": "action", "target": "long"}, {"source": "long", "target": "end"}]
    workflow_id = create(connection, parent)
    assert run(connection, workflow_id, "原始输入").status_code == 422
    response = start(connection, workflow_id)
    assert response.status_code == 202, response.text
    root = response.json()
    work_url = f"/api/v1/work-runs/{root['run_id']}"
    engine = WorkEngine(app.state.db, app.state.models, None, None, app.state.runtime.saver,
                        app.state.runtime.model_factory, capabilities_factory=lambda _: app.state.capabilities)

    if mode == "timeout":
        original = WorkflowRuntime.execute

        async def delay(runtime, node, value, *args, **kwargs):
            if node.kind == "transform":
                await asyncio.sleep(10)
            return await original(runtime, node, value, *args, **kwargs)

        monkeypatch.setattr(WorkflowRuntime, "execute", delay)

    async def execute(current):
        async def guard():
            await require_account(app.state.db, current["owner_id"], "work.execute")

        await engine.consume_approvals(current)
        selected = await binding(app.state.db, current)
        context = WorkWorkflow(engine, current, selected, None, guard)
        graph = await context.graph()
        state = Command(resume=current["resume_decision"]) if current["resume_decision"] else {
            "input": selected["input"], "values": {}, "output": "", "route": False,
        }
        result = await graph.ainvoke(state, {"configurable": {"thread_id": f"work:{current['id']}"},
                                             "recursion_limit": 20})
        if result.get("__interrupt__"):
            await engine.pause(current, result["__interrupt__"])
            raise WorkPaused()
        return {"text": result["output"]}

    worker = WorkWorker(app.state.db, execute)
    engine.events = worker
    assert connection.portal.call(worker.tick)
    assert connection.get(work_url).json()["status"] == "WAITING_APPROVAL"
    approval, = connection.get(f"{work_url}/approvals").json()["items"]
    trace_base = f"/api/v1/execution-traces/workflow/{root['workflow_run_id']}"
    trace = connection.get(trace_base)
    assert trace.status_code == 200, trace.text
    assert trace.json()['root']['id'] == root['run_id']
    steps = connection.get(trace_base + '/steps').json()['items']
    clarify = next(e for e in steps if e['event'] == 'node.started' and e['node_id'] == 'action')
    assert clarify['data']['kind'] == 'clarify' and clarify['data']['execution_id']
    work_evidence = connection.get(f"/api/v1/execution-traces/work/{root['run_id']}/evidence").json()
    assert work_evidence['approvals'][0]['workflow_execution_id'] == clarify['data']['execution_id']
    action, = approval["payload"]["action_requests"]
    assert action["name"] == "workflow_clarify"
    assert action["args"] == {"prompt": "要转换哪段文字？", "node_id": "action"}
    response_url = f"/api/v1/work-approvals/{approval['id']}/decisions"
    body = {"digest": approval["digest"]}
    assert connection.post(response_url, headers=ORIGIN, json={**body, "decision": "approve"}).status_code == 422
    if mode == "reject":
        body["decision"] = "reject"
    else:
        body["decision"] = "edit"
        answer = {"name": "workflow_clarify", "args": {"answer": " "}}
        body["edited_actions"] = [answer]
        assert connection.post(response_url, headers=ORIGIN, json=body).status_code == 422
        answer["args"]["answer"] = " zhixing "
    if mode == "complete":
        cookies = dict(connection.cookies)
        other = "clarification-outsider-" + uuid4().hex[:16]
        run_async(add_user(DATABASE, other, "integration-password"))
        login = connection.post("/api/v1/auth/login", headers=ORIGIN,
                                json={"username": other, "password": "integration-password"})
        assert login.status_code == 200
        assert connection.post(response_url, headers=ORIGIN, json=body).status_code == 404
        connection.cookies.clear()
        connection.cookies.update(cookies)
    assert connection.post(response_url, headers=ORIGIN, json=body).status_code == 200
    assert connection.post(response_url, headers=ORIGIN, json=body).status_code == 200
    assert connection.portal.call(worker.tick)
    result = connection.get(work_url).json()
    events = connection.get(f"{work_url}/events").json()["items"]
    completed = [item["data"]["node_id"] for item in events if item["event"] == "workflow.node"
                 and item["data"]["event"] == "node.completed"]
    assert completed.count("start") == 1
    if mode == "complete":
        assert result["status"] == "COMPLETED" and result["result"]["text"] == "ZHIXING"
        assert completed == ["start", "action", "long.0.start", "long.0.action", "long.0.end", "long", "end"]
    else:
        assert result["status"] == "FAILED"
        assert result["error_code"] == {
            "timeout": "WORKFLOW_LONG_TASK_TIMEOUT", "reject": "WORKFLOW_CLARIFICATION_REJECTED",
        }[mode]
        assert "end" not in completed
    final_steps = connection.get(trace_base + '/steps').json()['items']
    if mode == 'complete':
        assert any(e['event'] == 'workflow.entered' and e['data'].get('scope_id') for e in final_steps)
        assert any(e['event'] == 'node.completed' and e['node_id'] == 'long' for e in final_steps)
    assert connection.get(f"{work_url}/operations").json()["items"] == []
