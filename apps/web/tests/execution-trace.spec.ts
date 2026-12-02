import { expect, test, type Page } from "@playwright/test";

const id = "11111111-1111-4111-8111-111111111111";
const createdAt = "2026-01-01T00:00:00Z";
const finishedAt = "2026-01-01T00:00:01Z";
const run = {
  mode: "workflow", id, resource_id: id, title: "历史流程", status: "SUCCEEDED", source: "workflow",
  trace_id: id, created_at: createdAt, finished_at: finishedAt, duration_ms: 1000,
  parent_id: null, parent_mode: null, error_code: null,
};
const canvas = {
  definition: {
    nodes: [{ id: "target", kind: "transform", name: "旧节点", input: "input", parameters: {} }],
    edges: [],
  },
  layout: { target: { x: 40, y: 20 } },
};

async function openTrace(page: Page, stepPage: (after: string | null) => unknown) {
  await page.route("**/api/v1/**", async route => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace("/api/v1", "");
    const base = `/execution-traces/workflow/${id}`;
    let data: unknown = { items: [] };
    if (path === "/auth/me") data = { id, username: "轨迹测试", is_admin: true };
    if (path === base) data = { trace_id: id, root: run, anchor: run, children: [], more_children: false };
    if (path === `${base}/steps`) data = stepPage(url.searchParams.get("after"));
    if (path === `${base}/canvas`) data = { canvas, version: 2, revision: 4 };
    if (path === `${base}/steps/1`) data = { input: "当次输入" };
    if (path === `${base}/steps/2`) data = { output: "当次输出" };
    await route.fulfill({ json: data });
  });
  await page.goto(`/?trace=workflow:${id}`);
  return page.getByRole("dialog", { name: "运行轨迹" });
}

test("legacy node events use the recorded node ID across the lifecycle", async ({ page }) => {
  const dialog = await openTrace(page, () => ({
    items: [
      { event_id: 1, node_id: "target", event: "node.started", created_at: createdAt, data: {} },
      { event_id: 2, node_id: "target", event: "node.completed", created_at: finishedAt, data: {} },
      { event_id: 3, node_id: "loop.0.target", event: "node.started", data: { node_name: "同名子节点" } },
      { event_id: 4, node_id: "loop.1.target", event: "node.started", data: { node_name: "同名子节点" } },
      { event_id: 5, node_id: "loop.0.target", event: "node.completed", data: {} },
      { event_id: 6, node_id: "loop.1.target", event: "node.failed", data: {} },
      { event_id: 7, node_id: "loop.1.target", event: "node.handled", data: {} },
    ],
    cursor: 7, has_more: false, status: run.status,
  }));
  const steps = dialog.getByRole("region", { name: "执行步骤" });
  const legacy = steps.getByRole("button", { name: "旧节点", exact: true });
  await expect(legacy).toHaveCount(1);
  await expect(steps.getByRole("listitem").filter({ hasText: "旧节点" })).toContainText("完成");
  await expect(steps.getByRole("button", { name: "同名子节点" })).toHaveCount(2);
  await expect(steps).toContainText("已转入错误分支");
  await expect(steps).not.toContainText("结果未知");
  await expect(dialog.getByRole("button", { name: "定位失败" })).toHaveCount(0);
  await legacy.click();
  const detail = dialog.getByRole("region", { name: "步骤详情" });
  await expect(detail).toContainText("当次输入");
  await expect(detail).toContainText("当次输出");
});

test("a terminal run waits for later pages before inferring an interrupted node", async ({ page }) => {
  const dialog = await openTrace(page, after => after === "0" ? {
    items: [{ event_id: 1, node_id: "target", event: "node.started", created_at: createdAt,
      data: { execution_id: "execution-1" } }],
    cursor: 1, has_more: true, status: run.status,
  } : {
    items: [{ event_id: 2, node_id: "target", event: "node.completed", created_at: finishedAt,
      data: { execution_id: "execution-1" } }],
    cursor: 2, has_more: false, status: run.status,
  });
  const steps = dialog.getByRole("region", { name: "执行步骤" });
  const graph = dialog.getByRole("region", { name: "当次流程图" });
  await expect(steps).toContainText("等待后续步骤");
  await expect(graph).toContainText("等待后续步骤");
  await expect(steps).not.toContainText("结果未知");
  await expect(graph).not.toContainText("已中断，需核查");
  await expect(graph).toContainText("已发布版本 2");
  await expect(graph).toContainText("草稿修订 4");
  await steps.getByRole("button", { name: "加载后续步骤" }).click();
  await expect(steps.getByRole("listitem")).toHaveCount(1);
  await expect(steps).toContainText("完成");
  await expect(graph).toContainText("已完成");
});
