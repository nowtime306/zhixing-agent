"""Read run histories through the original resource permissions and recorded relationships."""

from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Query, Request

from app.errors import fail
from app.list_pagination import decode_cursor, page
from app.security import identity
from app.trace_projection import STEP_EVENTS, canvas, event_summary, evidence_text, status_summary

router = APIRouter(prefix="/api/v1/execution-traces", tags=["运行轨迹"])
Mode = Literal["ask", "work", "workflow"]
Source = Literal["ask", "work", "workflow", "external", "schedule", "batch", "organization"]
PERMISSIONS = {"ask": "chat.read", "work": "work.read", "workflow": "workflows.read"}

# Each projection independently joins its original owner. Parent visibility is checked in the same query.
RUNS = """
WITH visible_runs AS (
    SELECT 'ask' AS mode,r.id,r.conversation_id AS resource_id,c.title,r.status,r.created_at,r.finished_at,
           CASE WHEN r.origin='interactive' THEN 'ask' ELSE r.origin END AS source,
           NULL::uuid AS parent_id,NULL::text AS parent_mode,r.error_code,
           NULL::uuid AS trace_parent_id,NULL::text AS trace_parent_mode
    FROM task_runs r JOIN conversations c ON c.id=r.conversation_id
    WHERE %(ask)s AND c.owner_id=%(owner)s
    UNION ALL
    SELECT 'work',r.id,r.task_id,r.title,r.status,r.created_at,
           CASE WHEN r.status IN ('COMPLETED','FAILED','CANCELLED','NEEDS_REVIEW') THEN r.updated_at END,
           CASE WHEN r.origin='interactive' THEN 'work' ELSE r.origin END,
           NULL::uuid,NULL::text,r.error_code,NULL::uuid,NULL::text
    FROM work_queue_runs r WHERE %(work)s AND r.owner_id=%(owner)s
    UNION ALL
    SELECT 'workflow',r.id,w.id,coalesce(r.snapshot->>'name',w.name),coalesce(wr.status,r.status),
           r.created_at,r.finished_at,
           CASE WHEN wr.id IS NOT NULL OR wa.id IS NOT NULL THEN 'work'
                WHEN ar.id IS NOT NULL THEN 'ask' WHEN k.organization_id IS NOT NULL THEN 'organization'
                WHEN j.run_id IS NOT NULL THEN 'external' ELSE 'workflow' END,
           CASE WHEN %(ask)s AND ar.id IS NOT NULL THEN ar.id WHEN %(work)s THEN coalesce(wr.id,wa.id) END,
           CASE WHEN %(ask)s AND ar.id IS NOT NULL THEN 'ask'
                WHEN %(work)s AND coalesce(wr.id,wa.id) IS NOT NULL THEN 'work' END,
           r.snapshot->>'terminal_reason',coalesce(ar.id,wr.id,wa.id),
           CASE WHEN ar.id IS NOT NULL THEN 'ask' WHEN coalesce(wr.id,wa.id) IS NOT NULL THEN 'work' END
    FROM workflow_runs r JOIN workflows w ON w.id=r.workflow_id
    LEFT JOIN work_run_workflows f ON f.workflow_run_id=r.id
    LEFT JOIN work_queue_runs wr ON wr.id=f.run_id AND wr.owner_id=w.owner_id
    LEFT JOIN external_workflow_jobs j ON j.run_id=r.id
    LEFT JOIN api_credentials k ON k.id=j.credential_id AND k.owner_id=w.owner_id
    LEFT JOIN work_queue_runs wa ON wa.id=k.parent_work_run AND wa.owner_id=w.owner_id
    LEFT JOIN LATERAL (
        SELECT a.id FROM task_runs a JOIN conversations c ON c.id=a.conversation_id
        WHERE c.owner_id=w.owner_id AND a.id::text=r.snapshot->>'parent_ask_run'
          AND r.snapshot ? 'parent_ask_run'
    ) ar ON true
    WHERE %(workflow)s AND w.owner_id=%(owner)s
), traces AS (
    SELECT *,md5('zhixing-run-trace-v1:'||coalesce(trace_parent_mode,mode)||':'||
                 coalesce(trace_parent_id,id)::text)::uuid AS trace_id,
           md5('zhixing-run-list-v1:'||mode||':'||id::text)::uuid AS cursor_id
    FROM visible_runs
)
"""


def scope(user: dict) -> dict:
    return {"owner": user["id"], **{mode: user["is_admin"] or permission in user["permissions"]
                                    for mode, permission in PERMISSIONS.items()}}


def summary(row: dict) -> dict:
    started, finished = row["created_at"], row["finished_at"]
    fields = ("mode", "id", "resource_id", "status", "created_at", "finished_at", "source",
              "parent_id", "parent_mode", "error_code", "trace_id")
    public = {key: row[key] for key in fields}
    return {**public, "title": evidence_text(row["title"], 150),
            "duration_ms": max(0, int((finished - started).total_seconds() * 1000)) if finished else None}


async def visible(db, user: dict, mode: Mode, identifier: UUID) -> dict:
    parameters = scope(user)
    if parameters[mode]:
        rows = await db.fetch(RUNS + "SELECT * FROM traces WHERE mode=%(mode)s AND id=%(id)s",
                              {**parameters, "mode": mode, "id": identifier})
        if rows:
            return rows[0]
    fail(404, "NOT_FOUND", "运行不存在或无权查看")


@router.get("")
async def listing(request: Request, source: Source | None = None, status: str | None = None,
                  since: datetime | None = None, until: datetime | None = None,
                  identifier: UUID | None = None, before: str | None = None) -> dict:
    """Return permitted run summaries without reading message, input or output bodies."""
    user = await identity(request)
    cursor_scope = f"execution-traces:{source}:{status}:{since}:{until}:{identifier}"
    time, previous = decode_cursor(before, user["id"], cursor_scope)
    rows = await request.app.state.db.fetch(
        RUNS + "SELECT * FROM traces WHERE (%(source)s::text IS NULL OR source=%(source)s) "
        "AND (%(status)s::text IS NULL OR status=%(status)s) "
        "AND (%(since)s::timestamptz IS NULL OR created_at >= %(since)s) "
        "AND (%(until)s::timestamptz IS NULL OR created_at <= %(until)s) "
        "AND (%(identifier)s::uuid IS NULL OR id=%(identifier)s OR (trace_id=%(identifier)s AND parent_id IS NULL)) "
        "AND (%(before)s::timestamptz IS NULL OR (created_at,cursor_id)<(%(before)s,%(previous)s::uuid)) "
        "ORDER BY created_at DESC,cursor_id DESC LIMIT 31",
        {**scope(user), "source": source, "status": status, "since": since, "until": until,
         "identifier": identifier, "before": time, "previous": previous},
    )
    result = page(rows, 30, user["id"], cursor_scope, id_key="cursor_id")
    return {**result, "items": [summary(row) for row in result["items"]]}


@router.get("/{mode}/{identifier}")
async def trace(mode: Mode, identifier: UUID, request: Request) -> dict:
    user = await identity(request)
    db = request.app.state.db
    anchor = await visible(db, user, mode, identifier)
    root = await visible(db, user, anchor["parent_mode"], anchor["parent_id"]) if anchor["parent_id"] else anchor
    children = await db.fetch(
        RUNS + "SELECT * FROM traces WHERE parent_mode=%(mode)s AND parent_id=%(id)s ORDER BY created_at,id LIMIT 101",
        {**scope(user), "mode": root["mode"], "id": root["id"]},
    ) if root["mode"] != "workflow" else []
    return {"trace_id": root["trace_id"], "root": summary(root), "anchor": summary(anchor),
            "children": [summary(row) for row in children[:100]], "more_children": len(children) > 100}


EVENTS = {
    "ask": "run_events",
    "work": "work_run_events",
    "workflow": "workflow_node_events",
}


@router.get("/{mode}/{identifier}/steps")
async def steps(mode: Mode, identifier: UUID, request: Request,
                after: Annotated[int, Query(ge=0)] = 0, limit: Annotated[int, Query(ge=1, le=100)] = 60) -> dict:
    user = await identity(request)
    db = request.app.state.db
    run = await visible(db, user, mode, identifier)
    timestamp = "timestamp" if mode == "ask" else "created_at"
    node = ",node_id" if mode == "workflow" else ""
    rows = await db.fetch(
        f"SELECT event_id,event,{timestamp} AS created_at,data{node} FROM {EVENTS[mode]} "
        "WHERE run_id=%s AND event_id>%s AND event=ANY(%s) ORDER BY event_id LIMIT %s",
        (identifier, after, list(STEP_EVENTS), limit + 1),
    )
    return {"items": [event_summary(row) for row in rows[:limit]],
            "cursor": rows[min(len(rows), limit) - 1]["event_id"] if rows else after,
            "has_more": len(rows) > limit, "status": run["status"]}


@router.get("/{mode}/{identifier}/steps/{event_id}")
async def step_detail(mode: Mode, identifier: UUID, event_id: int, request: Request) -> dict:
    user = await identity(request)
    db = request.app.state.db
    await visible(db, user, mode, identifier)
    rows = await db.fetch(f"SELECT event,data FROM {EVENTS[mode]} WHERE run_id=%s AND event_id=%s",
                          (identifier, event_id))
    if not rows:
        fail(404, "NOT_FOUND", "执行步骤不存在或无权查看")
    event, data = rows[0]["event"], rows[0]["data"]
    if mode == "workflow" and event == "workflow.entered":
        return {"canvas": canvas(data.get("definition"), data.get("layout"))}
    if mode == "workflow" and event.startswith("node."):
        fields = ("input", "output", "error_code")
        return {key: evidence_text(data[key]) for key in fields if isinstance(data.get(key), str)}
    return {}


@router.get("/workflow/{identifier}/canvas")
async def workflow_canvas(identifier: UUID, request: Request) -> dict:
    user = await identity(request)
    db = request.app.state.db
    await visible(db, user, "workflow", identifier)
    rows = await db.fetch(
        "SELECT r.snapshot,v.layout FROM workflow_runs r LEFT JOIN workflow_versions v "
        "ON v.workflow_id=r.workflow_id AND to_jsonb(v.version)=r.snapshot->'published_version' "
        "WHERE r.id=%s", (identifier,),
    )
    if not rows:
        fail(404, "NOT_FOUND", "运行不存在或无权查看")
    snapshot = rows[0]["snapshot"]
    return {"canvas": canvas(snapshot.get("canvas_definition") or snapshot.get("definition"),
                             snapshot.get("layout", rows[0]["layout"])),
            "version": snapshot.get("published_version"), "revision": snapshot.get("revision"),
            "debug_node_id": snapshot.get("debug_node_id")}


@router.get("/{mode}/{identifier}/evidence")
async def evidence(mode: Mode, identifier: UUID, request: Request) -> dict:
    user = await identity(request)
    db = request.app.state.db
    run = await visible(db, user, mode, identifier)
    return await status_summary(db, user["id"], mode, run, scope(user)["workflow"])
