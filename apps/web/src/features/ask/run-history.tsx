"use client";

import { useEffect, useState, type FormEvent } from "react";
import { api } from "@/lib/api/platform";
import { statuses } from "@/locales/zh-CN/platform";
import { RunDiagnostics } from "./run-diagnostics";
import { sourceNames, TraceEntry, tracesEnabled, type TraceRun } from "./execution-trace";
import { executionLabels } from "./workflow-execution";

type Run = {
  id: string;
  conversation_id: string;
  conversation_title: string;
  model_id: string;
  status: string;
  created_at: string;
  finished_at: string | null;
};

export function RunHistory({ onOpen }: { onOpen: (id: string) => void }) {
  return tracesEnabled ? <UnifiedHistory onOpen={onOpen}/> : <AskRunHistory onOpen={onOpen}/>;
}

const traceStatuses = ["PENDING", "RUNNING", "WAITING_APPROVAL", "PAUSED", "SUCCEEDED", "COMPLETED", "FAILED", "CANCELLED", "NEEDS_REVIEW"];

function UnifiedHistory({ onOpen }: { onOpen: (id: string) => void }) {
  const [filters, setFilters] = useState(""), [runs, setRuns] = useState<TraceRun[]>([]);
  const [cursor, setCursor] = useState<string | null>(null), [error, setError] = useState("");
  const [loading, setLoading] = useState(true), [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api<{ items: TraceRun[]; next_cursor: string | null }>(`/execution-traces?${filters}`, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) { setRuns(data.items); setCursor(data.next_cursor); setError(""); } })
      .catch(reason => { if (!controller.signal.aborted) setError(reason.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [filters, retry]);

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget), next = new URLSearchParams();
    for (const key of ["source", "status", "identifier", "since", "until"]) {
      const value = form.get(key)?.toString().trim();
      if (value) next.set(key, key === "since" || key === "until" ? new Date(value).toISOString() : value);
    }
    setError(""); setCursor(null); setRuns([]); setLoading(true); setFilters(next.toString()); setRetry(value => value + 1);
  }

  async function showMore() {
    if (!cursor || loading) return;
    const params = new URLSearchParams(filters);
    params.set("before", cursor);
    setLoading(true); setError("");
    try {
      const result = await api<{ items: TraceRun[]; next_cursor: string | null }>(`/execution-traces?${params}`);
      setRuns(previous => [...new Map([...previous, ...result.items].map(item => [`${item.mode}:${item.id}`, item])).values()]);
      setCursor(result.next_cursor);
    } catch (reason) { setError((reason as Error).message); }
    finally { setLoading(false); }
  }

  return <section className="run-history"><p>工作空间 / 运行记录</p><h1>运行记录</h1>
    <form className="execution-trace-filters" onSubmit={apply}>
      <label>来源<select name="source"><option value="">全部来源</option>{Object.entries(sourceNames).map(([value,label]) => <option value={value} key={value}>{label}</option>)}</select></label>
      <label>状态<select name="status"><option value="">全部状态</option>{traceStatuses.map(value => <option value={value} key={value}>{executionLabels[value]}</option>)}</select></label>
      <label>开始时间<input name="since" type="datetime-local"/></label>
      <label>结束时间<input name="until" type="datetime-local"/></label>
      <label>轨迹编号或运行编号<input name="identifier" placeholder="输入完整编号" pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"/></label>
      <button type="submit" disabled={loading}>查询</button>
    </form>
    {loading && <p role="status">正在读取运行记录…</p>}
    {error && <p role="alert" className="platform-error">{error} <button type="button" onClick={() => setRetry(value => value + 1)}>重试</button></p>}
    {!loading && !error && !runs.length && <p>没有匹配的运行记录。</p>}
    {runs.map(run => <div key={`${run.mode}:${run.id}`}>
      <article className="run-history-card"><div><strong>{run.title}</strong>
        <p>{sourceNames[run.source]} · {executionLabels[run.status] || run.status} · {new Date(run.created_at).toLocaleString("zh-CN")}
          {run.duration_ms !== null && ` · ${run.duration_ms} 毫秒`}</p>
        <small>{run.id}</small></div>
        <div><TraceEntry mode={run.mode} id={run.id}/>{run.mode === "ask" && <button type="button" onClick={() => onOpen(run.resource_id)}>查看对话</button>}</div>
      </article>
      {run.mode === "ask" && <RunDiagnostics id={run.id} active={["PENDING", "RUNNING"].includes(run.status)}/>}
    </div>)}
    {cursor && <button type="button" disabled={loading} onClick={() => void showMore()}>加载更早运行</button>}
  </section>;
}

function AskRunHistory({ onOpen }: { onOpen: (id: string) => void }) {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api<{ items: Run[] }>("/runs")
      .then((data) => setRuns(data.items))
      .catch((reason) => setError(reason.message));
  }, []);
  return (
    <section className="run-history">
      <p>工作空间 / 运行记录</p>
      <h1>运行记录</h1>
      <p>查看当前账号最近的 100 次运行，打开对应对话查看消息和工具结果。</p>
      {error && (
        <div
          role="alert"
          className="platform-error"
        >
          {error}
        </div>
      )}
      {!runs && !error && <p>正在读取运行记录…</p>}
      {runs?.length === 0 && (
        <p>还没有运行记录，开始一次智能对话后将在这里显示。</p>
      )}
      {runs?.map((run) => (
        <div key={run.id}>
        <article className="run-history-card">
          <div>
            <strong>{run.conversation_title}</strong>
            <p>
              {statuses[run.status] || run.status} ·{" "}
              {new Date(run.created_at).toLocaleString("zh-CN")}
            </p>
          </div>
          <button onClick={() => onOpen(run.conversation_id)}>查看对话</button>
        </article>
        <RunDiagnostics id={run.id} active={["PENDING", "RUNNING"].includes(run.status)} />
        </div>
      ))}
    </section>
  );
}
