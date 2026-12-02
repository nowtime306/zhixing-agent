CREATE TABLE workflow_run_tool_calls (
    workflow_run_id uuid NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
    ask_run_id uuid REFERENCES task_runs(id) ON DELETE CASCADE,
    work_run_id uuid REFERENCES work_queue_runs(id) ON DELETE CASCADE,
    call_id text NOT NULL CHECK(length(call_id) BETWEEN 1 AND 512),
    CHECK ((ask_run_id IS NULL) <> (work_run_id IS NULL)),
    UNIQUE (ask_run_id, call_id),
    UNIQUE (work_run_id, call_id)
);
CREATE INDEX workflow_run_tool_calls_child ON workflow_run_tool_calls(workflow_run_id);
CREATE INDEX workflow_runs_ask_parent ON workflow_runs ((snapshot->>'parent_ask_run'))
    WHERE snapshot ? 'parent_ask_run';
