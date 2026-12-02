import type { WorkflowDefinition, WorkflowEdge, WorkflowLayout } from "./workflow-editor";

const workNodeKinds = new Set(["approval", "code", "clarify", "long_task"]);
export const isWorkNode = (kind: string) => workNodeKinds.has(kind);

export type WorkflowRun = {
  id: string; status: string; input: string; output: string | null; created_at: string;
  finished_at?: string | null; published_layout?: WorkflowLayout | null;
  error_node?: string | null; task_id?: string | null; work_status?: string | null;
  routed?: boolean; routing_run_id?: string;
  snapshot?: { revision?: number; published_version?: number; definition?: WorkflowDefinition;
    canvas_definition?: WorkflowDefinition; layout?: WorkflowLayout; debug_node_id?: string; debug_variables?: Record<string, string> };
};
export type NodeEvent = {
  event_id: number; node_id: string; event: string; created_at?: string;
  data: { kind?: string; input?: string; output?: string; duration_ms?: number; error_code?: string;
    iteration?: number; maximum?: number; matched?: boolean; execution_id?: string; edge?: WorkflowEdge };
};
export type NodeExecution = {
  status: string; kind?: string; input?: string; output?: string; duration_ms?: number; error_code?: string;
};
export const executionLabels: Record<string, string> = {
  PENDING: "等待执行", RUNNING: "运行中", SUCCEEDED: "已完成", COMPLETED: "已完成", FAILED: "执行失败",
  HANDLED: "已处理错误", WAITING_APPROVAL: "等待审批", WAITING_CLARIFICATION: "等待补充", PAUSED: "已暂停", NEEDS_REVIEW: "需要核查",
  CANCELLED: "已取消", INTERRUPTED: "已中断，需核查", WAITING_FOR_STEPS: "等待后续步骤",
};
export function nodeExecutions(events: NodeEvent[], runStatus?: string): Record<string, NodeExecution> {
  const result: Record<string, NodeExecution> = {};
  for (const event of events) {
    if (event.event === "edge.taken") continue;
    const previous = result[event.node_id] || { status: "PENDING" };
    const status = ({ "node.started": "RUNNING", "node.completed": "SUCCEEDED", "node.failed": "FAILED", "node.handled": "HANDLED" } as Record<string, string>)[event.event];
    result[event.node_id] = { ...previous, ...event.data, status: status || previous.status };
  }
  for (const value of Object.values(result)) {
    if (value.status !== "RUNNING") continue;
    if (runStatus === "WAITING_APPROVAL" && value.kind === "clarify") value.status = "WAITING_CLARIFICATION";
    else if (["WAITING_APPROVAL", "PAUSED", "NEEDS_REVIEW", "WAITING_FOR_STEPS"].includes(runStatus || "")) value.status = runStatus!;
    else if (["FAILED", "CANCELLED", "SUCCEEDED", "COMPLETED"].includes(runStatus || "")) value.status = "INTERRUPTED";
  }
  return result;
}

export function firstFailedEvent(events: NodeEvent[]) {
  const handled = new Set(events.filter(event => event.event === "node.handled").map(event => event.data.execution_id || event.node_id));
  return events.find(event => event.event === "node.failed" && !handled.has(event.data.execution_id || event.node_id));
}
