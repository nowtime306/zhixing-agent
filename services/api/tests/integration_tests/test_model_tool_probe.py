"""Tool verification and submission preflight against an isolated PostgreSQL database."""

from types import SimpleNamespace
from uuid import uuid4

import pytest
from langchain_core.messages import AIMessage
from test_api import ORIGIN
from test_api import client as client


def configured_model(connection, app):
    owner = connection.get("/api/v1/auth/me").json()["id"]
    connection.portal.call(app.state.db.execute, "UPDATE users SET is_admin=true WHERE id=%s", (owner,))
    response = connection.post("/api/v1/admin/models", headers=ORIGIN, json={
        "name": uuid4().hex, "model": "offline", "base_url": "http://provider.invalid/v1",
    })
    assert response.status_code == 201
    return response.json()["id"]


@pytest.mark.parametrize("valid", [True, False])
def test_probe_only_declares_valid_function_calls(client, valid):
    connection, app = client
    identifier = configured_model(connection, app)

    class Model:
        def bind_tools(self, tools, *, tool_choice):
            assert tools[0]["name"] == tool_choice == "verify_tool_support"
            return self

        async def ainvoke(self, message):
            return AIMessage(content="", tool_calls=[{
                "id": "probe", "name": "verify_tool_support", "args": {"value": "ok" if valid else "wrong"},
            }])

    app.state.runtime.model_factory = lambda config: Model()
    result = connection.post(f"/api/v1/admin/models/{identifier}/test-tools", headers=ORIGIN)
    assert result.status_code == 200 and result.json()["success"] is valid
    model = next(row for row in connection.get("/api/v1/admin/models").json()["items"] if row["id"] == identifier)
    assert model["supports_tools"] is (True if valid else None)
    assert model["revision"] == (2 if valid else 1)


def test_probe_does_not_declare_a_concurrently_edited_model(client):
    connection, app = client
    identifier = configured_model(connection, app)

    class Model:
        def bind_tools(self, *args, **kwargs):
            return self

        async def ainvoke(self, message):
            await app.state.db.execute("UPDATE model_configs SET revision=revision+1 WHERE id=%s", (identifier,))
            return SimpleNamespace(tool_calls=[{"name": "verify_tool_support", "args": {"value": "ok"}}])

    app.state.runtime.model_factory = lambda config: Model()
    result = connection.post(f"/api/v1/admin/models/{identifier}/test-tools", headers=ORIGIN)
    assert result.status_code == 409
    row = connection.portal.call(app.state.db.fetch,
                                 "SELECT * FROM model_capability_declarations WHERE model_id=%s", (identifier,))
    assert row == []


def test_unverified_search_rejected_before_creating_a_run(client):
    connection, app = client
    identifier = configured_model(connection, app)
    connection.portal.call(app.state.db.execute,
                           "UPDATE model_configs SET base_url='https://api.deepseek.com',model='deepseek-flash' "
                           "WHERE id=%s",
                           (identifier,))
    conversation = connection.post("/api/v1/conversations", headers=ORIGIN, json={"title": "preflight"}).json()["id"]
    result = connection.post(f"/api/v1/conversations/{conversation}/runs", headers=ORIGIN,
                             json={"model_id": identifier, "message": "查新闻", "native_search": True})
    assert result.status_code == 422 and result.json()["error"]["code"] == "MODEL_TOOLS_UNVERIFIED"
    assert connection.portal.call(app.state.db.fetch,
                                  "SELECT id FROM task_runs WHERE conversation_id=%s", (conversation,)) == []
    result = connection.post(f"/api/v1/conversations/{conversation}/runs", headers=ORIGIN,
                             json={"model_id": identifier, "message": "你好", "native_search": False})
    assert result.status_code == 202
    connection.get(f"/api/v1/runs/{result.json()['run_id']}/events")


def test_non_admin_cannot_probe_tools(client):
    connection, _ = client
    response = connection.post("/api/v1/admin/models/test/test-tools", headers=ORIGIN)
    assert response.status_code == 403


def test_deepseek_forced_probe_uses_non_thinking_mode(client):
    connection, app = client
    identifier = configured_model(connection, app)
    connection.portal.call(app.state.db.execute,
                           "UPDATE model_configs SET base_url='https://api.deepseek.com/v1' WHERE id=%s", (identifier,))

    class Model:
        def bind_tools(self, *args, **kwargs):
            return self

        def bind(self, *, extra_body):
            assert extra_body == {"thinking": {"type": "disabled"}}
            return self

        async def ainvoke(self, message):
            return SimpleNamespace(tool_calls=[{"name": "verify_tool_support", "args": {"value": "ok"}}])

    app.state.runtime.model_factory = lambda config: Model()
    assert connection.post(f"/api/v1/admin/models/{identifier}/test-tools", headers=ORIGIN).json()["success"] is True
