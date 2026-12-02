"""Unified trace reads preserve evidence, pagination and original resource authority."""

from uuid import uuid4

from test_api import DATABASE, ORIGIN, add_user, run_async
from test_api import client as client
from test_workflow_composition import create, definition


ROOT = "/api/v1/execution-traces"


def test_workflow_trace_pages_and_redacts_details_and_all_routes_check_ownership(client):
    connection, _ = client
    workflow = create(connection, definition(operation="upper"))
    response = connection.post(f"/api/v1/workflows/{workflow}/test-runs", headers=ORIGIN,
                               json={"text": 'plain text\nCookie: session=hidden-one; staff=hidden-two\n'
                                             'api_key="hidden-three"'})
    assert response.status_code == 200, response.text
    identifier = response.json()["id"]
    path = f"{ROOT}/workflow/{identifier}"
    detail = connection.get(path)
    assert detail.status_code == 200, detail.text
    trace_id = detail.json()["trace_id"]
    assert trace_id != identifier
    assert all(connection.get(ROOT, params={"identifier": number}).json()["items"][0]["id"] == identifier
               for number in (identifier, trace_id))

    events, cursor = [], 0
    while True:
        batch = connection.get(f"{path}/steps", params={"after": cursor, "limit": 2})
        assert batch.status_code == 200, batch.text
        batch = batch.json()
        events.extend(batch["items"])
        cursor = batch["cursor"]
        if not batch["has_more"]:
            break
    assert sorted({event["event_id"] for event in events}) == [event["event_id"] for event in events]
    assert any(event["event"] == "edge.taken" for event in events)
    first = events[0]["event_id"]
    assert "input" not in events[0]["data"]
    evidence = connection.get(f"{path}/steps/{first}").json()
    assert evidence["input"].startswith("plain text")
    assert not any(secret in evidence["input"] for secret in ("hidden-one", "hidden-two", "hidden-three"))
    assert connection.get(f"{path}/canvas").status_code == 200
    assert connection.get(f"{path}/evidence").status_code == 200

    other = "global-trace-other-" + uuid4().hex
    run_async(add_user(DATABASE, other, "integration-password"))
    connection.cookies.clear()
    connection.post("/api/v1/auth/login", headers=ORIGIN, json={"username": other, "password": "integration-password"})
    for suffix in ("", "/steps", f"/steps/{first}", "/canvas", "/evidence"):
        assert connection.get(path + suffix).status_code == 404
    for number in (identifier, trace_id):
        assert connection.get(ROOT, params={"identifier": number}).json()["items"] == []
