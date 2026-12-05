const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createElement } = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

test("Usage renders history and account data with missing fields", async (t) => {
  const { createServer } = await import("vite");
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, ws: false, watch: null },
  });
  t.after(() => vite.close());
  const { UsageCards } = await vite.ssrLoadModule("/web/Usage.jsx");
  const render = (history, accounts) => renderToStaticMarkup(createElement(UsageCards, {
    history: { data: history }, accounts: { data: accounts },
  }));

  const empty = render({}, {});
  assert.match(empty, /此时段没有用量记录/);
  assert.match(empty, /未检测到已配置的用量账户/);
  assert.match(empty, /class="usage-total"[^>]*>0</);

  const partial = render({ sources: [{ status: "partial" }] }, { codex: {} });
  assert.match(partial, /部分用量数据不可用/);
  assert.match(partial, /当前登录未提供额度/);
  assert.match(partial, /<b>Codex<\/b>\s*<strong>—<\/strong>/);

  const antigravity = render({}, { antigravity: { windows: [{
    id: "gemini-weekly", label: "Gemini Models · 7d", usedPercent: 49,
    resetsAt: "2026-12-11T03:05:06Z",
  }] } });
  assert.match(antigravity, /<b>Antigravity<\/b>/);
  assert.match(antigravity, /Gemini Models · 7d/);
  assert.match(antigravity, /剩余 51%/);
});
