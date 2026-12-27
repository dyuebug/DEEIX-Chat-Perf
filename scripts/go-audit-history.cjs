// 仅编译历史加载路径，替换 React 调度、凭证和 HTTP 边界。无真实网络、文件库或服务。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const esbuild = require(process.argv[2] || "esbuild");

function extract(file, from, until) {
  const source = fs.readFileSync(path.join(__dirname, "../apps/web", file), "utf8");
  const a = source.indexOf(from);
  const b = source.indexOf(until, a + 1);
  assert(a >= 0 && b > a, "重新核对 " + file + " 中的边界");
  return source.slice(a, b);
}

const hook = "features/chat/hooks/use-chat-data.ts";
const code = [
  extract(hook, "const MESSAGE_PAGE_SIZE", "type ChatDataState"),
  extract("shared/api/conversation.ts", "export async function listMessagesPage(", "export async function listMessages(").replace("export ", ""),
  extract("shared/api/authed-client.ts", "export async function authedRequest", "function buildAuthedFetchInit").replace("export ", ""),
  extract("shared/api/http-client.ts", "export function resolveAbortError", "function normalizeApiErrorMessage").replace("export ", ""),
  extract("../../packages/core/src/auth/refresh.ts", "async function withAuthRetry", "return { refreshAccessToken, recoverAccessToken, withAuthRetry }"),
  "const authClient = { withAuthRetry };",
  "const historySignalRef = { current: null };",
  "function mount(conversationID) {",
  extract(hook, "React.useEffect(() => {", "const reload = React.useCallback"),
  extract(hook, "const loadOlderMessages = React.useCallback", "const cancelResumedGeneration ="),
  "return loadOlderMessages;",
  "}",
].join("\n");
const js = esbuild.transformSync(code, { loader: "ts" }).code;

const flush = () => new Promise(done => setImmediate(done));

function fixture(overrides) {
  let cleanup;
  const stateRef = { current: { messages: [] } };
  const mount = vm.runInNewContext(js + "\nmount", {
    URLSearchParams, AbortController, pathParam: encodeURIComponent,
    previousConversationIDRef: { current: null }, reloadToken: 0, t: x => x,
    React: { useEffect(fn) { cleanup = fn(); }, useCallback: fn => fn },
    stateRef,
    setState(fn) { stateRef.current = typeof fn === "function" ? fn(stateRef.current) : fn; },
    host: { classifyError: error => error.status === 401 ? "unauthorized" : "other" },
    ...overrides,
  });
  return {
    open(id) { cleanup?.(); return mount(id); },
    close() { cleanup?.(); },
    get state() { return stateRef.current; },
  };
}

async function run(lateToken) {
  const pending = [];
  let bytes = 0;
  let stale = 0;
  const auth = Promise.withResolvers();
  let requests = 0;
  let aborted = 0;
  const app = fixture({
    resolveAccessToken: () => auth.promise,
    apiRequest(url, options) {
      requests++;
      const { promise, resolve } = Promise.withResolvers();
      pending.push(() => {
        if (options.signal?.aborted) {
          aborted++;
          return resolve({ total: 0, results: [] });
        }
        const id = url.split("/")[4];
        const n = Number(new URL(url, "http://local.invalid").searchParams.get("page_size"));
        const body = JSON.stringify({ total: n, results: Array.from({ length: n }, (_, i) =>
          ({ id: i + 1, publicID: id + "-" + i, content: "x".repeat(4096) })) });
        bytes += Buffer.byteLength(body);
        if (id !== "c5") stale += Buffer.byteLength(body);
        resolve(JSON.parse(body));
      });
      return promise;
    },
  });
  if (!lateToken) auth.resolve("mock");
  for (let i = 1; i <= 5; i++) {
    app.open("c" + i);
    await flush();
  }
  const issuedBeforeLastFlush = requests;
  if (lateToken) auth.resolve("mock");
  await flush();
  for (const finish of pending.reverse()) {
    finish();
    await flush();
  }
  assert.equal(requests, lateToken ? 1 : 5);
  assert.equal(aborted, lateToken ? 0 : 4);
  assert.equal(stale, 0);
  const { state } = app;
  assert.equal(state.conversationPublicID, "c5");
  assert.equal(state.messages.length, 30);
  assert.equal(state.messages[0].publicID, "c5-0");
  app.close();
  console.log(JSON.stringify({ lateToken, issuedBeforeLastFlush, requests, aborted, bytes, stale, final: state.conversationPublicID }));
}

async function checkHistoryLifecycle() {
  const calls = [];
  const refresh = Promise.withResolvers();
  let token = "mock";
  const app = fixture({
    resolveAccessToken: () => token,
    recoverAccessToken: () => refresh.promise,
    apiRequest(url, options) {
      const task = Promise.withResolvers();
      calls.push({ url, ...options, ...task });
      return task.promise;
    },
  });
  const page = id => ({ total: 50, results: [{ publicID: "m" + id, id }] });
  async function ready(id, tailID) {
    const older = app.open(id);
    await flush();
    calls.at(-1).resolve(page(tailID));
    await flush();
    return older;
  }

  // 即使 HTTP 层忽略取消并迟到，A → B → A 的旧上翻也不能混进新页。
  const first = await ready("a", 30);
  const late = first();
  await flush();
  const old = calls.at(-1);
  assert.match(old.url, /before_id=30/);
  await ready("b", 40);
  const current = await ready("a", 31);
  assert.equal(old.signal.aborted, true);
  const loading = current();
  await flush();
  assert.match(calls.at(-1).url, /before_id=31/);
  old.resolve(page(10));
  assert.equal(await late, false);
  assert.equal(app.state.loadingOlder, true);
  assert.equal(app.state.messages.length, 1);
  calls.at(-1).reject(new Error("offline"));
  assert.equal(await loading, false);
  assert.equal(app.state.loadingOlder, false);
  const retry = current();
  await flush();
  calls.at(-1).resolve({ total: 50, results: [...page(29).results, ...page(31).results] });
  assert.equal(await retry, true);
  assert.equal(app.state.messages.map(m => m.id).join(","), "29,31");

  // 同会话重载时，旧上翻等待令牌后不发请求。
  const delayed = Promise.withResolvers();
  token = delayed.promise;
  const before = calls.length;
  const skipped = current();
  token = "mock";
  await ready("a", 32);
  delayed.resolve("late");
  assert.equal(await skipped, false);
  assert.equal(calls.length, before + 1);

  // 首屏 401 刷新期间切换，不重试已取消的请求。
  app.open("b");
  await flush();
  const expired = calls.at(-1);
  expired.reject({ status: 401 });
  await flush();
  const count = calls.length;
  await ready("a", 33);
  refresh.resolve("refreshed");
  await flush();
  assert.equal(expired.signal.aborted, true);
  assert.equal(calls.length, count + 1);
  assert.equal(app.state.errorMsg, "");
  assert.equal(app.state.messages[0].id, 33);
  app.close();
  assert.equal(calls.at(-1).signal.aborted, true);
  console.log("history lifecycle ok");
}

run(false).then(() => run(true)).then(checkHistoryLifecycle).catch(error => { console.error(error); process.exitCode = 1; });
