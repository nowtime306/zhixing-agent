"use client";

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "@/lib/api/platform";
import { executionLabels, type NodeEvent } from "./workflow-execution";
import { nodeLabels, WorkflowEditor, type WorkflowDefinition, type WorkflowLayout } from "./workflow-editor";
import { arrangeWorkflow } from "./workflow-design";
import "./execution-trace.css";

export const tracesEnabled = process.env.NEXT_PUBLIC_EXECUTION_TRACES !== "off";
export type TraceMode = "ask" | "work" | "workflow";
type Target = { mode: TraceMode; id: string };
export type TraceRun = Target & {
  resource_id: string; title: string; status: string; source: string; trace_id: string;
  created_at: string; finished_at: string | null; duration_ms: number | null;
  parent_id: string | null; parent_mode: TraceMode | null; error_code: string | null;
};
export const sourceNames: Record<string, string> = {
  ask: "智能对话", work: "任务", workflow: "工作流", external: "外部 API", organization: "组织调用", schedule: "定时任务", batch: "批次",
};
type Trace = { trace_id: string; root: TraceRun; anchor: TraceRun; children: TraceRun[]; more_children: boolean };
type Data = NodeEvent["data"] & {
  version?: number;
  call_id?: string; name?: string; node_name?: string; kind?: string; event?: string; tool_status?: string;
  scope_id?: string; parent_scope_id?: string; parent_execution_id?: string; canvas_node_id?: string;
};
type StepEvent = NodeEvent & { data: Data };
type Canvas = { definition: WorkflowDefinition; layout: WorkflowLayout | null };
type Approval = { id: string; decision: string | null; workflow_execution_id?: string; expires_at: string; consumed_at?: string; created_at: string };
type Operation = { id: string; approval_id: string; name: string; status: string; created_at: string };
type Evidence = {
  approvals?: Approval[]; operations?: Operation[];
  artifacts?: { id: string; size: number; created_at: string }[];
  workflow_calls?: { call_id: string; workflow_run_id: string }[];
  members?: { id: string; tool_call_id: string; role_name: string; status: string; created_at: string; finished_at: string | null }[];
  models?: { call_id: string; status: string; role_name: string; input_tokens: number | null; output_tokens: number | null; team_call_id: string | null }[];
  browser_actions?: { request_id: string; kind: string; status: string; created_at: string }[];
  restored_from?: string;
};
type StepPage = { items: StepEvent[]; cursor: number; has_more: boolean; status: string };
const TraceContext = createContext<((target: Target) => void) | null>(null);
const tracePath = (target: Target) => `/execution-traces/${target.mode}/${encodeURIComponent(target.id)}`;
const activeStatus = (status?: string) => ["PENDING", "RUNNING", "WAITING_APPROVAL", "PAUSED"].includes(status || "");
const dateTime = (value?: string | null) => value ? new Date(value).toLocaleString("zh-CN") : "";
const sameRun = (left: Target, right: Target) => left.id === right.id && left.mode === right.mode;
const statusText = (status: string) => executionLabels[status] || ({ UNKNOWN: "结果未知", KNOWN: "已报告", TIMED_OUT: "运行超时", APPROVED: "已批准", STARTED: "已开始" } as Record<string,string>)[status] || status;

export function TraceEntry({ mode, id, label = "查看轨迹" }: Target & { label?: string }) {
  const open = useContext(TraceContext);
  return open && <button type="button" onClick={() => open({ mode, id })}>{label}</button>;
}

export function ExecutionTraceProvider({ children, onOpenSource }: { children: ReactNode; onOpenSource: (run: TraceRun) => void }) {
  const [target, setTarget] = useState<Target | null>(null);
  useEffect(() => {
    if (!tracesEnabled) return;
    function read() {
      const value = new URLSearchParams(window.location.search).get("trace");
      const match = /^(ask|work|workflow):([\da-f-]{36})$/i.exec(value || "");
      setTarget(match ? { mode: match[1] as TraceMode, id: match[2] } : null);
    }
    read();
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, []);
  function select(next: Target | null) {
    const url = new URL(window.location.href);
    if (next) url.searchParams.set("trace", `${next.mode}:${next.id}`);
    else url.searchParams.delete("trace");
    window.history.replaceState(null, "", url);
    setTarget(next);
  }
  return <TraceContext.Provider value={tracesEnabled ? select : null}>{children}
    {target && <TraceDialog target={target} onClose={() => select(null)} onSelect={select}
      onOpenSource={run => { select(null); onOpenSource(run); }} />}
  </TraceContext.Provider>;
}

function TraceDialog({ target, onClose, onSelect, onOpenSource }: {
  target: Target; onClose: () => void; onSelect: (target: Target) => void; onOpenSource: (run: TraceRun) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="execution-trace" aria-label="运行轨迹" onCancel={event => { event.preventDefault(); onClose(); }}>
    <header className="execution-trace-top"><h2>运行轨迹</h2><button type="button" autoFocus onClick={onClose}>关闭轨迹</button></header>
    <TraceBody key={`${target.mode}:${target.id}`} target={target} onSelect={onSelect} onOpenSource={onOpenSource}/>
  </dialog>;
}

function TraceBody({ target, onSelect, onOpenSource }: { target: Target; onSelect: (target: Target) => void; onOpenSource: (run: TraceRun) => void }) {
  const [trace, setTrace] = useState<Trace | null>(null), [error, setError] = useState(""), [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const result = await api<Trace>(tracePath(target), { signal: controller.signal });
        if (controller.signal.aborted) return;
        setTrace(result); setError("");
        if (activeStatus(result.root.status) || activeStatus(result.anchor.status)) timer = setTimeout(() => void load(), 2500);
      } catch (reason) { if (!controller.signal.aborted) setError((reason as Error).message); }
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [target, retry]);
  return <>
    {error && <p className="platform-error" role="alert">{error} <button type="button" onClick={() => setRetry(value => value + 1)}>重试</button></p>}
    {!trace && !error && <p role="status">正在读取轨迹…</p>}
    {trace && <>
      <div className="execution-trace-summary">
        <strong>{trace.root.title}</strong> <span>{sourceNames[trace.root.source]} · {statusText(trace.root.status)}</span>
        <span>{dateTime(trace.root.created_at)}{trace.root.duration_ms !== null && ` · 总耗时 ${trace.root.duration_ms} 毫秒`}</span>
        <span>轨迹编号 <code>{trace.trace_id}</code> <button type="button" onClick={() => void navigator.clipboard.writeText(trace.trace_id)}>复制轨迹编号</button></span>
        <span>运行编号 <code>{trace.anchor.id}</code> <button type="button" onClick={() => void navigator.clipboard.writeText(trace.anchor.id)}>复制运行编号</button></span>
      </div>
      <nav className="execution-trace-runs" aria-label="关联运行">
        {[trace.root, ...trace.children.filter(item => !sameRun(trace.root, item)),
          ...(!sameRun(trace.root, trace.anchor) && !trace.children.some(item => sameRun(trace.anchor, item)) ? [trace.anchor] : [])].map(run =>
          <button key={`${run.mode}:${run.id}`} type="button" aria-pressed={sameRun(run, trace.anchor)} onClick={() => onSelect(run)}>
            {sameRun(run, trace.root) && "来源 · "}{run.title} · {statusText(run.status)}</button>)}
        {trace.more_children && <span>此处显示最早 100 条关联运行</span>}
      </nav>
      <TraceTimeline run={trace.anchor} root={trace.root} children={trace.children} onSelect={onSelect} onOpenSource={onOpenSource}/>
    </>}
  </>;
}

type Step = { key: string; first: StepEvent; events: StepEvent[] };

function stepKey(event: StepEvent): string {
  if (event.data.call_id) return `call:${event.data.call_id}`;
  if (event.data.execution_id) return `execution:${event.data.execution_id}`;
  if (event.node_id && ["node.started", "node.completed", "node.failed", "node.handled"].includes(event.event)) {
    // Older runs recorded the full node ID, including each nested invocation's prefix.
    return `node:${JSON.stringify([event.data.scope_id || null, event.node_id])}`;
  }
  return `event:${event.event_id}`;
}

function orderedSteps(events: StepEvent[]): Step[] {
  const steps = new Map<string, Step>();
  for (const event of events) {
    if (event.event === "edge.taken") continue;
    const key = stepKey(event);
    const previous = steps.get(key);
    if (previous) previous.events.push(event);
    else steps.set(key, { key, first: event, events: [event] });
  }
  return [...steps.values()];
}

function stepStatus(step: Step, runStatus: string, incomplete: boolean) {
  const last = step.events.at(-1)!;
  if (last.event === "node.failed" || last.data.tool_status === "error") return "失败";
  if (last.event === "node.handled") return "已转入错误分支";
  if (last.event === "tool.interrupted") return "结果未知";
  if (last.event === "tool.completed") return last.data.tool_status === "success" ? "完成" : "已返回";
  if (last.event === "node.completed") return "完成";
  if (["node.started", "tool.started", "tool.requested"].includes(last.event)) {
    if (runStatus === "WAITING_APPROVAL" && last.data.kind === "clarify") return statusText("WAITING_CLARIFICATION");
    if (["WAITING_APPROVAL", "PAUSED"].includes(runStatus)) return statusText(runStatus);
    if (!activeStatus(runStatus)) return incomplete ? statusText("WAITING_FOR_STEPS") : "结果未知";
    return "进行中";
  }
  if (last.event === "workflow.entered") return `第 ${last.data.iteration} 次 · 版本 ${last.data.version}`;
  if (last.event === "loop.progress") return `第 ${last.data.iteration}/${last.data.maximum} 轮${last.data.matched ? " · 已满足停止条件" : ""}`;
  return ({ "run.started": "运行开始", "run.completed": "运行完成", "run.failed": "运行失败", "run.cancelled": "已取消",
    "run.interrupted": "已中断", "run.needs_review": "需要核查", "run.paused": "已暂停", "run.waiting_approval": "等待审批",
    "run.resumed": "已恢复", "step.updated": "步骤更新", "workflow.node": "流程步骤" } as Record<string,string>)[last.event] || last.event;
}

function TraceTimeline({ run, root, children, onSelect, onOpenSource }: {
  run: TraceRun; root: TraceRun; children: TraceRun[]; onSelect: (target: Target) => void; onOpenSource: (run: TraceRun) => void;
}) {
  const [events, setEvents] = useState<StepEvent[]>([]), [cursor, setCursor] = useState(0), [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true), [error, setError] = useState(""), [reload, setReload] = useState(0);
  const [selection, setSelection] = useState<Step | null>(null), [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [metadata, setMetadata] = useState<{ canvas: Canvas | null; version?: number | null; revision?: number | null; debug_node_id?: string }>();
  const [evidence, setEvidence] = useState<Evidence>({}), [evidenceError, setEvidenceError] = useState("");
  const base = tracePath(run);
  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      try {
        const result = await api<StepPage>(`${base}/steps?after=${cursor}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setEvents(previous => [...new Map([...previous, ...result.items].map(item => [item.event_id, item])).values()]);
        setMore(result.has_more); setLoading(false); setError("");
        if (!result.has_more && activeStatus(run.status) && result.cursor !== cursor) setCursor(result.cursor);
      } catch (reason) { if (!controller.signal.aborted) { setError((reason as Error).message); setLoading(false); } }
    }
    void read();
    const timer = activeStatus(run.status) && !more ? setInterval(() => void read(), 2000) : undefined;
    return () => { controller.abort(); clearInterval(timer); };
  }, [base, cursor, more, reload, run.status]);
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const requests = [Promise.all([api<Evidence>(`${base}/evidence`, options),
      run.mode === "workflow" && root.mode === "work" ? api<Evidence>(`${tracePath(root)}/evidence`, options) : Promise.resolve(null),
    ]).then(([result, parent]) => {
      if (!controller.signal.aborted) {
        setEvidence(parent ? { ...result, approvals: parent.approvals?.filter(item => item.workflow_execution_id), operations: parent.operations } : result);
        setEvidenceError("");
      }
    })];
    if (run.mode === "workflow") requests.push(api<typeof metadata>(`${base}/canvas`, options).then(result => { if (!controller.signal.aborted) setMetadata(result); }));
    Promise.all(requests).catch(reason => { if (!controller.signal.aborted) setEvidenceError(reason.message); });
    return () => controller.abort();
  }, [base, reload, run.mode, run.status, cursor, root.mode, root.id]);
  const steps = useMemo(() => orderedSteps(events.filter(event => !metadata?.debug_node_id || event.node_id === metadata.debug_node_id || event.data.scope_id)), [events, metadata?.debug_node_id]);
  const incomplete = more || loading || Boolean(error);
  const failure = steps.map(step => step.events.at(-1)!).filter(event => event.event === "node.failed")
    .reduce<StepEvent | undefined>((first, event) => !first || event.event_id < first.event_id ? event : first, undefined);
  const selected = steps.find(step => step.key === selection?.key) || selection;
  const scopeId = selected?.first.data.scope_id;
  const selectedScope = events.find(event => event.event === "workflow.entered" && event.data.scope_id === scopeId);
  const canvasId = selected?.first.data.canvas_node_id || selected?.first.node_id;
  function pick(step: Step) {
    setSelection(step);
    setExpanded(previous => new Set([...previous, step.key]));
  }
  function locateFailure(event: StepEvent) {
    const step = steps.find(item => item.events.some(candidate => candidate.event_id === event.event_id));
    if (!step) return;
    pick(step);
    setExpanded(previous => new Set([...previous, ...steps.filter(item => item.first.event === "workflow.entered" || item.events.some(candidate => candidate.data.execution_id)).map(item => item.key)]));
  }
  const work = root.mode === "work" ? root : run.mode === "work" ? run : undefined;
  function renderStep(step: Step): ReactNode {
    const data = step.first.data;
    const status = stepStatus(step, run.status, incomplete);
    const name = data.name || data.node_name || metadata?.canvas?.definition.nodes.find(node => node.id === step.first.node_id)?.name
      || (data.kind && nodeLabels[data.kind as keyof typeof nodeLabels]) || step.first.node_id || status;
    const subflows = steps.filter(item => item.first.event === "workflow.entered" && data.execution_id && item.first.data.parent_execution_id === data.execution_id);
    const inner = step.first.event === "workflow.entered" ? steps.filter(item => item.first.event !== "workflow.entered" && item.first.data.scope_id === data.scope_id) : subflows;
    const child = children.find(item => item.id === evidence.workflow_calls?.find(link => link.call_id === data.call_id)?.workflow_run_id);
    const member = evidence.members?.find(item => item.tool_call_id === data.call_id);
    const approvals = evidence.approvals?.filter(item => data.execution_id && item.workflow_execution_id === data.execution_id) || [];
    return <li key={step.key}>
      <div className="execution-trace-step"><button type="button" aria-pressed={selected?.key === step.key} onClick={() => pick(step)}>{name}</button>
        <small>{status} · {dateTime(step.first.created_at)}</small>
        {inner.length > 0 && <button type="button" aria-expanded={expanded.has(step.key)} onClick={() => setExpanded(previous => {
          const next = new Set(previous); if (next.has(step.key)) next.delete(step.key); else next.add(step.key); return next;
        })}>{expanded.has(step.key) ? "收起子步骤" : "展开子步骤"}</button>}</div>
      {child && <button type="button" onClick={() => onSelect(child)}>查看子运行 · {child.title}</button>}
      {member && <small>{member.role_name} · {statusText(member.status)} · {dateTime(member.created_at)}{member.finished_at && ` 至 ${dateTime(member.finished_at)}`}</small>}
      {work && approvals.map(approval => <button key={approval.id} type="button" onClick={() => onOpenSource(work)}>
        {data.kind === "clarify" && approvalStatus(approval) === "等待审批" ? "等待补充 · 补充信息" : `${approvalStatus(approval)} · 查看审批`}</button>)}
      {expanded.has(step.key) && inner.length > 0 && <ol>{inner.map(renderStep)}</ol>}
    </li>;
  }
  return <>
    <div className="execution-trace-runs">
      <button type="button" onClick={() => onOpenSource(run)}>{run.mode === "ask" ? "查看原对话" : run.mode === "work" ? "打开任务详情" : "打开原工作流记录"}</button>
      {work && run.mode !== "work" && <button type="button" onClick={() => onOpenSource(work)}>查看任务审批与产物</button>}
      {failure && <button type="button" onClick={() => locateFailure(failure)}>定位失败</button>}
      {error && <span role="alert">{error} <button type="button" onClick={() => setReload(value => value + 1)}>重试步骤</button></span>}
      {evidenceError && <span role="alert">{evidenceError} <button type="button" onClick={() => setReload(value => value + 1)}>重试关联记录</button></span>}
    </div>
    <div className="execution-trace-columns">
      <section aria-label="执行步骤"><h3>执行步骤</h3>
        {loading && <p role="status">正在读取步骤…</p>}
        {!loading && !steps.length && <p>暂无已记录的步骤。</p>}
        <ol>{steps.filter(step => !step.first.data.scope_id && !step.first.data.parent_execution_id).map(renderStep)}</ol>
        {more && <button type="button" onClick={() => { setLoading(true); setCursor(events.at(-1)?.event_id || cursor); }}>加载后续步骤</button>}
      </section>
      {run.mode === "workflow" && <TraceCanvas key={scopeId || "root"} base={base} canvas={metadata?.canvas} scope={selectedScope}
        version={metadata?.version} revision={metadata?.revision}
        status={incomplete && !activeStatus(run.status) ? "WAITING_FOR_STEPS" : run.status} events={events} node={canvasId} onSelect={id => {
          const step = steps.find(item => (item.first.data.canvas_node_id || item.first.node_id) === id && item.first.data.scope_id === scopeId);
          if (step) pick(step);
        }}/>}
      <section aria-label="步骤详情"><h3>步骤详情</h3>
        {selected ? <StepDetail key={selected.key} base={base} step={selected} mode={run.mode}/> : <p>选择一步查看记录。</p>}
        {run.error_code && <p>运行记录 · {run.error_code}</p>}
        <RunEvidence evidence={evidence} onSelect={onSelect}/>
      </section>
    </div>
  </>;
}

function TraceCanvas({ base, canvas, scope, version, revision, status, events, node, onSelect }: {
  base: string; canvas?: Canvas | null; scope?: StepEvent; version?: number | null; revision?: number | null;
  status: string; events: StepEvent[]; node?: string; onSelect: (id: string) => void;
}) {
  const [nested, setNested] = useState<Canvas | null>(), [error, setError] = useState(""), [retry, setRetry] = useState(0);
  const scopeEvent = scope?.event_id;
  useEffect(() => {
    if (!scopeEvent) return;
    const controller = new AbortController();
    api<{ canvas: Canvas | null }>(`${base}/steps/${scopeEvent}`, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) { setNested(result.canvas); setError(""); } })
      .catch(reason => { if (!controller.signal.aborted) setError(reason.message); });
    return () => controller.abort();
  }, [base, retry, scopeEvent]);
  const current = scope ? nested : canvas;
  const scopeId = scope?.data.scope_id;
  const canvasEvents = useMemo(() => events.filter(item => item.data.scope_id === scopeId && item.event !== "workflow.entered")
    .map(item => ({ ...item, node_id: item.data.canvas_node_id || item.node_id })), [events, scopeId]);
  const layout = useMemo(() => {
    if (!current) return {};
    if (Object.keys(current.layout || {}).length) return current.layout!;
    try { return arrangeWorkflow(current.definition); } catch { return {}; }
  }, [current]);
  const focus = useMemo(() => node && current?.definition.nodes.some(item => item.id === node) ? { id: node, sequence: 0 } : undefined, [current, node]);
  return <section className="execution-trace-canvas" aria-label="当次流程图"><h3>{scope?.data.name || "当次流程图"}</h3>
    {scope ? scope.data.version != null && <p>已发布版本 {scope.data.version}</p> : <>
      {version != null && <p>已发布版本 {version}</p>}
      {revision != null && <p>草稿修订 {revision}</p>}
    </>}
    {error ? <p role="alert">{error} <button type="button" onClick={() => setRetry(value => value + 1)}>重试画布</button></p>
      : current === undefined ? <p>正在读取画布…</p> : !current ? <p>当时的流程定义未记录，可查看已记录的步骤。</p> : <>
        {!Object.keys(current.layout || {}).length && <p>当时的画布坐标未保存，已自动排列。</p>}
        {canvasEvents.length > 0 && !canvasEvents.some(event => event.event === "edge.taken") && <p>路径未记录</p>}
        <WorkflowEditor definition={current.definition} layout={layout} models={[]} readOnly events={canvasEvents}
          runStatus={status} traceSelection={node || ""} focusRequest={focus} onSelect={onSelect}
          onChange={() => {}} onLayout={() => {}} onInvalid={() => {}} traceCanvasOnly/>
      </>}
  </section>;
}

function StepDetail({ step, base, mode }: { step: Step; base: string; mode: TraceMode }) {
  const [data, setData] = useState<Record<string, string>>({}), [error, setError] = useState(""), [retry, setRetry] = useState(0);
  const first = step.first.event_id;
  const last = step.events.at(-1)!.event_id;
  const hasDetail = mode === "workflow" && step.first.event.startsWith("node.");
  useEffect(() => {
    if (!hasDetail) return;
    const controller = new AbortController();
    Promise.all([...new Set([first, last])].map(id => api<Record<string, string>>(`${base}/steps/${id}`, { signal: controller.signal })))
      .then(results => { if (!controller.signal.aborted) { setData(Object.assign({}, ...results)); setError(""); } })
      .catch(reason => { if (!controller.signal.aborted) setError(reason.message); });
    return () => controller.abort();
  }, [base, first, last, hasDetail, retry]);
  const final = step.events.at(-1)!;
  return <div className="execution-trace-detail">
    <p>{dateTime(step.first.created_at)}{last !== first && ` 至 ${dateTime(final.created_at)}`}</p>
    {step.first.data.call_id && <p>调用编号 <code>{step.first.data.call_id}</code></p>}
    {step.first.data.execution_id && <p>执行编号 <code>{step.first.data.execution_id}</code></p>}
    {final.data.duration_ms !== undefined && <p>耗时 {final.data.duration_ms} 毫秒</p>}
    {(data.error_code || final.data.error_code) && <p role="status">{data.error_code || final.data.error_code}</p>}
    {data.input !== undefined && <><h4>输入</h4><pre>{data.input}</pre></>}
    {data.output !== undefined && <><h4>输出</h4><pre>{data.output}</pre></>}
    {error && <p role="alert">{error} <button type="button" onClick={() => setRetry(value => value + 1)}>重试详情</button></p>}
  </div>;
}

function approvalStatus(item: Approval) {
  return item.decision === "reject" ? "已拒绝" : item.consumed_at ? "已继续" : item.decision ? "已批准" :
    Date.parse(item.expires_at) <= Date.now() ? "审批已过期" : "等待审批";
}

function RunEvidence({ evidence, onSelect }: { evidence: Evidence; onSelect: (target: Target) => void }) {
  return <>
    {evidence.restored_from && <p><button type="button" onClick={() => onSelect({ mode: "work", id: evidence.restored_from! })}>查看恢复来源</button></p>}
    {!!evidence.approvals?.length && <details><summary>审批与操作（{evidence.approvals.length}）</summary>
      <ul>{evidence.approvals.map(item => <li key={item.id}>{approvalStatus(item)} · {dateTime(item.created_at)}
        <ul>{evidence.operations?.filter(operation => operation.approval_id === item.id).map(operation => <li key={operation.id}>{operation.name} · {statusText(operation.status)}</li>)}</ul></li>)}</ul>
    </details>}
    {!!evidence.artifacts?.length && <details><summary>任务产物（{evidence.artifacts.length}）</summary>
      <ul>{evidence.artifacts.map(item => <li key={item.id}>{item.size} 字节 · {dateTime(item.created_at)}</li>)}</ul></details>}
    {!!evidence.browser_actions?.length && <details><summary>浏览器操作（{evidence.browser_actions.length}）</summary>
      <ul>{evidence.browser_actions.map(item => <li key={item.request_id}>{item.kind} · {statusText(item.status)} · {dateTime(item.created_at)}</li>)}</ul></details>}
    {!!evidence.models?.length && <details><summary>模型调用（{evidence.models.length}）</summary>
      <ul>{evidence.models.map(item => <li key={item.call_id}>{item.role_name} · {statusText(item.status)} · {item.input_tokens ?? "未报告"} / {item.output_tokens ?? "未报告"}</li>)}</ul></details>}
  </>;
}
