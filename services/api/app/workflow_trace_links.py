"""Persist workflow trace events and links to the exact tool invocations."""

from typing import Literal
from uuid import UUID

from psycopg.types.json import Jsonb


async def record_node_event(database, run: UUID, node: str, event: str, data: dict, *, dedupe: bool = False) -> None:
    """Serialize inserts per run so a cursor cannot pass a late parallel write."""
    await database.execute(
        "WITH locked AS (SELECT id FROM workflow_runs WHERE id=%s FOR UPDATE) "
        "INSERT INTO workflow_node_events(run_id,node_id,event,data) SELECT id,%s,%s,%s FROM locked "
        "WHERE NOT %s OR NOT EXISTS (SELECT 1 FROM workflow_node_events "
        "WHERE run_id=locked.id AND node_id=%s AND event=%s AND data->>'execution_id'=%s)",
        (run, node, event, Jsonb(data), dedupe, node, event, data.get("execution_id")),
    )


async def record_tool_link(
    connection, workflow: UUID, parent: UUID, mode: Literal["ask", "work"], call_id: str | None
) -> None:
    """Associate the child with a single provider call in the admission transaction."""
    if call_id and len(call_id) <= 512:
        await connection.execute(
            "INSERT INTO workflow_run_tool_calls(workflow_run_id,ask_run_id,work_run_id,call_id) "
            "VALUES(%s,%s,%s,%s) ON CONFLICT DO NOTHING",
            (workflow, parent if mode == "ask" else None, parent if mode == "work" else None, call_id),
        )
