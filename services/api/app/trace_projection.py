"""Allowlisted timeline projections for read-only traces."""

import re
from uuid import UUID

_SECRET = re.compile(
    r"(?im)\b(?:authorization|proxy-authorization|cookie|set-cookie|x-[\w-]+(?:key|token|secret)|"
    r"(?:api[_-]?key|password|passwd|(?:access|refresh|session)[_-]?token|secret))\b[\"']?\s*[:=]\s*"
    r"(?:\"(?:[^\"\\]|\\.)*\"|'(?:[^'\\]|\\.)*'|[^\r\n;,}\]]+)|"
    r"\bbearer\s+[^\s,;]+|\bsk-[\w-]{8,}|(?<=://)[^/\s]+:[^/@\s]+@"
)
_COOKIE = re.compile(r"(?im)^\s*(?:cookie|set-cookie)\s*:[^\r\n]*")


def evidence_text(value: str, limit: int = 4000) -> str:
    """Redact recognizable credential formats before bounding displayed text."""
    text = _SECRET.sub("[已脱敏]", _COOKIE.sub("[已脱敏]", value))
    return text[:limit] + ("…" if len(text) > limit else "")


def canvas(definition: dict | None, layout: dict | None) -> dict | None:
    if (not isinstance(definition, dict) or not isinstance(definition.get("nodes"), list)
            or not isinstance(definition.get("edges"), list)):
        return None
    nodes = [{"id": node["id"], "kind": node["kind"], "input": node.get("input", "input"),
              "name": evidence_text(node.get("name") or "", 100), "parameters": {}}
             for node in definition["nodes"] if isinstance(node, dict) and "kind" in node and "id" in node]
    ids = {node["id"] for node in nodes}
    edges = [{"source": edge["source"], "target": edge["target"], "case": edge.get("case")}
             for edge in definition["edges"]
             if isinstance(edge, dict) and edge.get("source") in ids and edge.get("target") in ids]
    return {"definition": {"nodes": nodes, "edges": edges}, "layout": layout}


STEP_EVENTS = (
    "node.started", "node.completed", "node.failed", "node.handled", "edge.taken", "workflow.entered", "loop.progress",
    "tool.started", "tool.requested", "tool.completed", "tool.interrupted",
    "run.started", "run.failed", "run.completed", "run.cancelled", "run.interrupted", "run.needs_review",
    "run.waiting_approval", "run.paused", "run.resumed", "workflow.node", "step.updated",
)
STEP_FIELDS = (
    "call_id", "name", "kind", "error_code", "duration_ms", "iteration", "maximum", "matched", "execution_id",
    "canvas_node_id", "parent_execution_id", "scope_id", "parent_scope_id", "node_id", "node_name", "version",
    "event", "tool_status",
)


def event_summary(row: dict) -> dict:
    data = {key: evidence_text(value, 512) if isinstance(value, str) else value
            for key in STEP_FIELDS if isinstance(value := row["data"].get(key), (str, int, bool))}
    if row["event"] == "edge.taken" and isinstance(edge := row["data"].get("edge"), dict):
        data["edge"] = {key: edge.get(key) for key in ("source", "target", "case")}
    return {**row, "data": data}


async def status_summary(db, owner: UUID, mode: str, run: dict, workflow_visible: bool) -> dict:
    identifier = run["id"]
    evidence = {"models": await db.fetch(
        "SELECT call_id,status,role_name,team_call_id,created_at,finished_at,input_tokens,output_tokens,failure_code "
        "FROM model_usage WHERE owner_id=%s AND mode=%s AND run_id=%s ORDER BY created_at,call_id LIMIT 100",
        (owner, mode, identifier),
    )}
    if mode in {"ask", "work"}:
        evidence.update(await tool_evidence(db, owner, mode, identifier, workflow_visible))
    if mode == "work":
        evidence.update(await work_evidence(db, owner, identifier, workflow_visible))
    return evidence


async def tool_evidence(db, owner: UUID, mode: str, identifier: UUID, workflow_visible: bool) -> dict:
    # The column is fixed by the validated mode, and the link's child must pass workflow ownership as well.
    column = "ask_run_id" if mode == "ask" else "work_run_id"
    members = await db.fetch(
        f"SELECT id,tool_call_id,role_name,status,error_code,created_at,finished_at FROM team_calls "
        f"WHERE owner_id=%s AND {column}=%s ORDER BY created_at,id LIMIT 100", (owner, identifier),
    )
    links = await db.fetch(
        f"SELECT l.call_id,l.workflow_run_id FROM workflow_run_tool_calls l "
        f"JOIN workflow_runs r ON r.id=l.workflow_run_id JOIN workflows w ON w.id=r.workflow_id "
        f"WHERE l.{column}=%s AND w.owner_id=%s ORDER BY l.call_id LIMIT 100", (identifier, owner),
    ) if workflow_visible else []
    return {"members": members, "workflow_calls": links}


async def work_evidence(db, owner: UUID, identifier: UUID, workflow_visible: bool) -> dict:
    approvals = await db.fetch(
        "SELECT id,decision,created_at,decided_at,consumed_at,expires_at, "
        "CASE WHEN %s THEN payload->>'workflow_execution_id' END AS workflow_execution_id FROM work_approvals "
        "WHERE run_id=%s AND owner_id=%s ORDER BY created_at,id LIMIT 100", (workflow_visible, identifier, owner),
    )
    operations = await db.fetch(
        "SELECT o.id,o.approval_id,o.action_index,o.name,o.status,o.started_at,o.finished_at,o.created_at "
        "FROM operation_executions o JOIN work_approvals a ON a.id=o.approval_id "
        "WHERE o.run_id=%s AND a.owner_id=%s ORDER BY o.created_at,o.action_index,o.id LIMIT 100", (identifier, owner),
    )
    artifacts = await db.fetch(
        "SELECT id,size,created_at FROM work_artifacts WHERE run_id=%s AND owner_id=%s "
        "ORDER BY created_at,id LIMIT 100",
        (identifier, owner),
    )
    browser_actions = await db.fetch(
        "SELECT a.request_id,a.kind,a.status,a.reviewed_at,a.created_at FROM work_browser_actions a "
        "JOIN work_browser_controls c ON c.id=a.control_id JOIN work_queue_runs r ON r.id=c.run_id "
        "WHERE r.id=%s AND r.owner_id=%s ORDER BY a.created_at,a.request_id LIMIT 100", (identifier, owner),
    )
    sources = await db.fetch(
        "SELECT s.run_id FROM work_queue_runs r JOIN work_snapshots s ON s.id=r.restore_snapshot_id "
        "JOIN work_queue_runs old ON old.id=s.run_id AND old.owner_id=r.owner_id "
        "WHERE r.id=%s AND r.owner_id=%s", (identifier, owner),
    )
    return {"approvals": approvals, "operations": operations, "artifacts": artifacts,
            "browser_actions": browser_actions, "restored_from": sources[0]["run_id"] if sources else None}
