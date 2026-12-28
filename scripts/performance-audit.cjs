// 手动离线审计。参数依次为 esbuild 模块、Playwright 模块、Chromium 可执行文件（均可省略）。
const fs = require("node:fs");
const path = require("node:path");
const web = path.resolve(__dirname, "../apps/web");
const [builder, driver, executablePath] = process.argv.slice(2).filter((x) => !x.startsWith("--"));
let esbuild;
const stream = process.argv.includes("--stream");
const lines = process.argv.includes("--lines") || stream;
const profiling = process.argv.includes("--profile");
const entry = `
import React, {Profiler} from 'react';
import {createRoot} from '${profiling ? "react-dom/profiling" : "react-dom/client"}';
import {ChatArea} from '@/features/chat/components/sections/chat-area';
import {ThemeProvider} from '@/shared/components/theme-provider';
import {NextIntlClientProvider} from 'next-intl';
import {DEFAULT_MESSAGES} from '@/i18n/messages';
import {Toaster} from '@/components/ui/sonner';
import {resolveClipboardMarkdownPaste} from '@/features/chat/utils/markdown-paste';
import {areChatAreaMessagesRenderEqual} from '@/features/chat/model/chat-message-render';
window.sameMessage=areChatAreaMessagesRenderEqual;
import {createArtifactExtractor,extractArtifactsFromContent} from '@/features/chat/model/chat-artifacts';
import {parseStreamdownSegments} from '@/shared/components/markdown/streamdown-content';
const extractArtifactsFromMessages=messages=>messages.flatMap(m=>m.role==="assistant"?extractArtifactsFromContent(m):[]);
window.micro={resolveClipboardMarkdownPaste,extractArtifactsFromMessages,createArtifactExtractor,parseStreamdownSegments};
import {PreviewSheet} from '@/entities/file/components/file-preview/preview-sheet';
window.sheet=source=>root.render(<NextIntlClientProvider locale="en-US" timeZone="UTC" messages={DEFAULT_MESSAGES}>
  <PreviewSheet source={source} />
</NextIntlClientProvider>);
const root=createRoot(document.querySelector('main'));
const noop=()=>{};
const shared={title:"test",canOperateConversation:false,persistMessageFeedback:false,modelOptions:[],selectedPlatformModelName:"",labels:[],messageContentRef:{current:null},onRetryUserMessage:noop,onEditUserMessage:noop,onRetryAssistantMessage:noop,onEditAssistantMessage:noop,onCycleMessageBranch:noop,onModelChange:noop,onOpenCodeArtifact:noop,onForkMessage:noop,onDeleteMessage:noop};

function Fixture({messages, busy}) {
  const [value,setValue]=React.useState('');
  React.useLayoutEffect(()=>window.hit('fixtureCommit'));
  return <>
    <input id="draft" value={value} onChange={e=>setValue(e.target.value)} />
    <ChatArea {...shared} messages={messages} busy={busy}
      {...(window.regression ? {
        onOpenUIBlock:()=>value,
        onContinueAssistantMessage:noop,
        onEditAssistantMessage:()=>{window.saves++;return true},
      }:{})} />
  </>;
}
window.show=(messages,busy=false)=>{
  window.messages=messages;
  root.render(<NextIntlClientProvider locale="en-US" timeZone="UTC" messages={DEFAULT_MESSAGES}>
    <ThemeProvider>
      <Profiler id="chat" onRender={(_,phase,duration)=>window.recordCommit?.(phase,duration)}>
        <Fixture messages={messages} busy={busy} />
      </Profiler>
      <Toaster />
    </ThemeProvider>
  </NextIntlClientProvider>);
};
`;

// 只插入计数器，构建产物留在内存。源码形状改变时要求重新核对插桩点。
const markers = {
  "chat-area.tsx": [
    ["}: ChatAreaProps) {", "area", true],
    ["const screenshotMeta = (", "row"],
    ["const previousItem = index > 0 ? messages[index - 1] : null;", "visit"],
  ],
  "streamdown-render.tsx": [["const normalized = normalizeStreamdownContent(", "normalize"]],
  "chat-response-outline-rail.tsx": [
    ["(element) => ({ element, rect: element.getBoundingClientRect() })", "rect"],
  ],
};
async function build(extraEntry = "", extraPlugins = []) {
  const seen = new Set();
  const result = await esbuild.build({
    stdin: { contents: entry + extraEntry, resolveDir: web, loader: "tsx" },
    tsconfig: path.join(web, "tsconfig.json"),
    bundle: true,
    jsx: "automatic",
    minify: true,
    keepNames: lines,
    platform: "browser",
    format: "esm",
    write: false,
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
    loader: { ".woff2": "empty", ".css": "empty" },
    plugins: [
      ...extraPlugins,
      {
        name: "counters",
        setup(b) {
          b.onLoad(
            { filter: /(chat-area|streamdown-render|chat-response-outline-rail)\.tsx$/ },
            ({ path: file }) => {
              const key = path.basename(file);
              if (!markers[key]) return;
              let contents = fs.readFileSync(file, "utf8");
              for (const [match, label, after] of markers[key]) {
                if (contents.split(match).length !== 2) throw Error("检查插桩位置 " + key + " " + label);
                const hit = 'window.hit("' + label + '")';
                contents = contents.replace(
                  match,
                  label === "rect"
                    ? match.replace(
                        "element.getBoundingClientRect()",
                        "(" + hit + ",element.getBoundingClientRect())",
                      )
                    : after
                      ? match + hit + ";"
                      : hit + ";" + match,
                );
              }
              seen.add(key);
              return { contents, loader: "tsx" };
            },
          );
        },
      },
    ],
  });
  if (seen.size !== Object.keys(markers).length) throw Error("插桩不完整");
  return result.outputFiles[0].contents;
}
function setup() {
  const frame = () => new Promise((done) => requestAnimationFrame(done));
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  let sample;
  navigator.clipboard.writeText = async () => window.hit("write");
  document.execCommand = () => false;
  window.hit = (k) => {
    if (sample) {
      sample[k] = (sample[k] || 0) + 1;
      if (k === "fixtureCommit") sample.layoutEffect ??= performance.now() - sample.start;
    }
  };
  window.recordCommit = (phase, d) => {
    if (!sample) return;
    window.hit("commits");
    sample.render += d;
    sample.firstCommit ??= performance.now() - sample.start;
  };
  new PerformanceObserver((list) => {
    for (const e of list.getEntries())
      if (sample && e.startTime >= sample.start - 1 && e.duration > 50) {
        sample.long++;
        sample.maxTask = Math.max(sample.maxTask, e.duration);
      }
  }).observe({ entryTypes: ["longtask"] });
  let last;
  function track(t) {
    if (sample && last >= sample.start) {
      if (t - last > 25) sample.gaps++;
      sample.maxGap = Math.max(sample.maxGap, t - last);
    }
    last = t;
    requestAnimationFrame(track);
  }
  requestAnimationFrame(track);
  window.make = (n, prefix = "m") =>
    Array.from({ length: n }, (_, i) => {
      const id = i === n - 1 ? "target" : prefix + i;
      return {
        key: id,
        publicID: id,
        role: i % 2 ? "assistant" : "user",
        content: "Test " + i + " 中文文本 ".repeat(12),
        status: "completed",
        platformModelName: "Test",
        createdAt: "2026-01-02T01:23:45Z",
        updatedAt: "2026-01-02T01:23:48Z",
        inputTokens: 123,
        outputTokens: 1234,
        attachments: [],
      };
    });
  window.run = async ({ op, n, body }) => {
    const input = document.querySelector("#draft");
    const vp = document.querySelector("[data-slot=message-scroller-viewport]");
    const button = document.querySelector('[data-message-public-id="target"] button[aria-label="Copy"]');
    const next = op === "mount" ? make(n) : window.messages;
    const tail = (text, live) =>
      show([...next.slice(0, -1), { ...next.at(-1), isStreaming: live, content: text }], live);
    await frame();
    sample = {
      start: performance.now(),
      area: 0,
      visit: 0,
      row: 0,
      normalize: 0,
      rect: 0,
      render: 0,
      commits: 0,
      long: 0,
      maxTask: 0,
      gaps: 0,
      maxGap: 0,
    };
    if (op === "mount") show(next);
    if (op === "input") {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, input.value + "a");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (op === "busy" || op === "idle") show(next, op === "busy");
    if (op === "start" || op === "end") tail(next.at(-1).content, op === "start");
    if (op === "stream") {
      for (let i = 0; i < 10; i++) {
        tail(next.at(-1).content + "a".repeat(i + 1), true);
        await sleep(50);
      }
    }
    if (op === "live" || op === "body") tail(body, op === "live");
    if (op === "copy") {
      const old = button.querySelector("svg");
      button.click();
      while (old === button.querySelector("svg") && performance.now() - sample.start < 2000) await frame();
      if (old === button.querySelector("svg")) throw Error("无图标反馈");
      sample.iconFrame = performance.now() - sample.start;
    }
    if (op === "scroll") {
      const range = vp.scrollHeight - vp.clientHeight;
      sample.range = range;
      for (let i = 0; i < 30; i++) {
        vp.scrollTop = (range * i) / 29;
        await frame();
      }
    }
    await frame();
    await frame();
    sample.twoFrames = performance.now() - sample.start;
    await sleep(op === "mount" || op === "body" ? 450 : 120);
    const s = sample;
    sample = null;
    delete s.start;
    if (!["scroll", "copy"].includes(op) && !s.fixtureCommit) throw Error(op + " 未提交");
    s.dom = document.getElementsByTagName("*").length;
    s.rows = document.querySelectorAll("[data-chat-message-id]").length;
    return s;
  };
}
function microBench() {
  const result = [];
  const {
    resolveClipboardMarkdownPaste: paste,
    parseStreamdownSegments: parse,
    extractArtifactsFromMessages: artifacts,
  } = window.micro;
  function bench(kind, n, action) {
    const measure = () => {
      const t = performance.now();
      const v = action();
      return [performance.now() - t, v?.markdown?.length ?? v?.length ?? 0];
    };
    const [first, size] = measure();
    const times = Array.from({ length: 5 }, () => measure()[0]);
    result.push({ kind, n, size, first, ms: times });
  }
  for (const n of [100, 1000, 10000, 50000, 100000]) {
    const data = new DataTransfer();
    data.setData("text/plain", "abcdefghij".repeat(n / 10));
    bench("plain", n, () => paste(data));
    data.setData("text/html", "<strong>abcdefghij</strong>".repeat(n / 10));
    bench("html", n, () => paste(data));
    const text = "## Test\n\n- 123456789\n".repeat(Math.ceil(n / 20)).slice(0, n);
    bench("segments", n, () => parse(text, { normalizeHTMLVisualFences: true, parseThinking: true }));
  }
  for (const n of [10, 100, 500, 1000, 3000]) {
    const items = window.make(n);
    for (const m of items) m.content = "abc\n".repeat(225) + "\n~~~html\n<div>test</div>\n~~~\n";
    bench("artifacts", n, () => artifacts(items));
  }
  return result;
}
// 仅复现排序、计数和子串谓词的成本。不打开任何文件数据库。
function sqlBench() {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE messages(id INTEGER PRIMARY KEY, conversation_id INTEGER, deleted_at INTEGER, content TEXT);
      CREATE INDEX by_conversation ON messages(conversation_id)`);
    const insert = db.prepare("INSERT INTO messages VALUES(?,1,NULL,?)");
    let previous = 0;
    for (const n of [10, 100, 500, 1000, 3000]) {
      for (let i = previous + 1; i <= n; i++) insert.run(i, "abcdef".repeat(160) + i);
      previous = n;
      const base = " FROM messages WHERE conversation_id=1 AND deleted_at IS NULL";
      const statements = {
        count: "SELECT count(*) AS total" + base,
        offset: "SELECT id" + base + " ORDER BY id LIMIT 30 OFFSET " + Math.max(n - 30, 0),
        desc: "SELECT id" + base + " ORDER BY id DESC LIMIT 30",
        miss: "SELECT id" + base + " AND LOWER(content) LIKE '%absent%' LIMIT 1",
      };
      const result = { n };
      for (const [name, sql] of Object.entries(statements)) {
        const statement = db.prepare(sql);
        const runs = name === "miss" ? 3 : 100;
        const execute = () => (name === "desc" ? statement.all().reverse() : statement.all());
        const rows = execute();
        if ((name === "count" && rows[0].total !== n) || (name === "miss" && rows.length)) throw Error(name);
        if (
          ["offset", "desc"].includes(name) &&
          (rows.length !== Math.min(n, 30) || rows.at(-1).id !== n || rows[0].id !== Math.max(1, n - 29))
        )
          throw Error(name);
        const times = Array.from({ length: 5 }, () => {
          const start = performance.now();
          for (let i = 0; i < runs; i++) execute();
          return (performance.now() - start) / runs;
        }).sort((a, b) => a - b);
        result[name] = +times[2].toFixed(4);
        if (n === 3000)
          result[name + "Plan"] = db
            .prepare("EXPLAIN QUERY PLAN " + sql)
            .all()
            .map((x) => x.detail);
      }
      console.log(JSON.stringify(result));
    }
  } finally {
    db.close();
  }
}
// 直接编译 Hook 中的回调，替换屏幕、编码和上传边界，无权限申请或外部请求。
async function checkCapture() {
  const file = fs.readFileSync(path.join(web, "features/chat/hooks/use-chat-attachments.ts"), "utf8");
  const a = file.indexOf("const onCaptureScreenshot = React.useCallback(");
  const b = file.indexOf("}, [onUploadFiles, t]);", a);
  if (a < 0 || b < 0) throw Error("检查截图回调位置");
  const js = esbuild.transformSync(file.slice(a, b + "}, [onUploadFiles, t]);".length), {loader:"ts"}).code;
  for (const mode of ["success", "uploadFailed", "captureFailed", "denied", "unsupported"]) {
    let stops = 0, errors = 0, uploads = 0, duringUpload = null;
    const stream = {getTracks: () => [{stop: () => stops++}]};
    const image = {};
    const pending = Promise.withResolvers();
    const run = require("node:vm").runInNewContext(js + "\nonCaptureScreenshot()", {
      React: {useCallback: x => x}, toast: {error: () => errors++}, t: x => x,
      navigator: mode === "unsupported" ? {} : {mediaDevices: {getDisplayMedia: async () => {
        if (mode === "denied") throw Error(mode);
        return stream;
      }}},
      captureScreenshotFile: async s => {
        if (s !== stream || stops || mode === "captureFailed") throw Error(mode);
        return image;
      },
      onUploadFiles: async files => {
        if (files[0] !== image) throw Error("错误的截图文件");
        uploads++;
        duringUpload = stops;
        await pending.promise;
        if (mode === "uploadFailed") throw Error(mode);
      },
    });
    await new Promise(done => setImmediate(done));
    pending.resolve();
    await run;
    console.log(JSON.stringify({mode, duringUpload, stops, errors, uploads}));
    if (errors !== Number(mode !== "success") || stops !== Number(!["denied","unsupported"].includes(mode)) ||
        uploads !== Number(["success","uploadFailed"].includes(mode)) || (uploads && duringUpload !== 1))
      throw Error("截图资源生命周期异常");
  }
}
async function checkStarred() {
  const model = fs.readFileSync(path.join(web,"entities/conversation/model/conversation-list.ts"),"utf8");
  const hook = fs.readFileSync(path.join(web,"entities/conversation/hooks/use-conversation-sidebar-list.ts"),"utf8");
  const a = hook.indexOf("async function fetchAllStarred(");
  const b = hook.indexOf("async function fetchActiveProjects",a);
  const size = hook.match(/const STARRED_DIALOG_PAGE_SIZE = \d+;/)?.[0];
  if (a < 0 || b < a || !size) throw Error("检查收藏加载器位置");
  const source = model.replaceAll("export function", "function") + "\n" + size + "\n" + hook.slice(a,b);
  const js = esbuild.transformSync(source, {loader:"ts"}).code;
  let items, requests, sorts, controller, mode;
  const api = require("node:vm").runInNewContext(js + "\n({sortByStarredAtDesc})");
  const instrumented = js.replace("function sortByStarredAtDesc(items) {","$& countSort();");
  if (instrumented === js) throw Error("检查收藏排序插桩");
  const load = require("node:vm").runInNewContext(instrumented + "\nfetchAllStarred", {
    countSort:()=>sorts++, DOMException, listConversations: async (_, {page,pageSize,signal}) => {
      requests++;
      if (mode === "error") throw Error("offline");
      if (mode === "cancel") {
        if (signal !== controller.signal) throw Error("取消信号未传入");
        controller.abort();
      }
      return {total:items.length, results:items.slice((page-1)*pageSize,page*pageSize)};
    },
  });
  for (const n of [100,1000,3000]) {
    items = Array.from({length:n}, (_,i)=>({publicID:String(i),starredAt:new Date((i*97%89)*1000).toISOString(),updatedAt:i%5?"invalid":null, title:i}));
    if (n > 100) items[105].publicID = "0";
    const expected = api.sortByStarredAtDesc([...new Map(items.map(x=>[x.publicID,x])).values()]);
    const ms = [];
    for (let i=0;i<5;i++) {
      requests = sorts = 0;
      const t = performance.now();
      const result = await load("mock");
      ms.push(+(performance.now()-t).toFixed(2));
      if (requests !== n/100 || result.length !== expected.length || result.some((x,i)=>x!==expected[i])) throw Error("去重、排序或翻页错误");
    }
    console.log(JSON.stringify({n,ms,requests,sorts}));
    if (sorts !== 1) throw Error("分页重复排序");
  }
  controller = new AbortController();
  mode = "cancel"; requests = 0;
  try { await load("mock",controller.signal); } catch(e) { if (e.name!=="AbortError") throw e; }
  console.log(JSON.stringify({cancelRequests:requests}));
  if (requests !== 1) throw Error("关闭后仍读取分页");
  await load("mock",controller.signal);
  if (requests !== 1) throw Error("已关闭的弹窗仍请求第一页");
  mode = "error";
  await require("node:assert/strict").rejects(load("mock"),/offline/);
  mode = "normal"; items = [];
  if ((await load("mock")).length) throw Error("空收藏");
}
async function main() {
  if (process.argv.includes("--sql")) return sqlBench();
  esbuild = require(builder || "esbuild");
  if (process.argv.includes("--capture")) return checkCapture();
  if (process.argv.includes("--starred")) return checkStarred();
  const { chromium } = require(driver || "playwright");
  const js = Buffer.from(await build());
  const worker = await esbuild.build({
    entryPoints: [path.join(web, "shared/components/markdown/highlight-worker.ts")],
    bundle: true, minify: true, write: false, platform: "browser",
  });
  const base = path.join(web, "out/_next/static");
  const files = fs
    .readdirSync(base, { recursive: true })
    .filter((f) => f.endsWith(".css"))
    .sort();
  if (!files.length) throw Error("需要本地导出样式 apps/web/out");
  const css = files.map((f) => fs.readFileSync(path.join(base, f), "utf8")).join("\n");
  const browser = await chromium.launch({ executablePath, headless: true });
  const timeout = setTimeout(() => {
    console.error("超时，终止浏览器");
    void browser.close();
  }, 180000);
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 820 }, serviceWorkers: "block" });
    const page = await ctx.newPage();
    let probe = "";
    page.on("pageerror", (e) => {
      console.error(e.message);
      process.exitCode = 1;
    });
    await page.route("**/*", (r) => {
      const u = new URL(r.request().url());
      if (u.origin !== "http://localhost:40827") return r.abort();
      if (u.pathname === "/probe.js") return r.fulfill({ contentType: "text/javascript", body: probe });
      if (u.pathname === "/app.js") return r.fulfill({ contentType: "text/javascript", body: js });
      if (u.pathname === "/highlight-worker.ts")
        return r.fulfill({ contentType: "text/javascript", body: Buffer.from(worker.outputFiles[0].contents) });
      if (u.pathname === "/app.css") return r.fulfill({ contentType: "text/css", body: css });
      if (u.pathname.startsWith("/_next/static/media/")) {
        const f = path.join(base, "media", path.basename(u.pathname));
        if (fs.existsSync(f) && f.endsWith(".woff2")) return r.fulfill({ path: f });
      }
      if (u.pathname !== "/") return r.abort();
      return r.fulfill({
        contentType: "text/html",
        headers: { "Content-Security-Policy": "script-src 'self'; worker-src 'self'" },
        body: '<!doctype html><html><meta charset="utf-8"><link rel="stylesheet" href="/app.css"><body><main class="flex flex-col" style="height:730px"></main><script type="module" src="/app.js"></script></body></html>',
      });
    });
    const session = await ctx.newCDPSession(page);
    await session.send("Performance.enable");
    const stats = async () =>
      Object.fromEntries(
        (await session.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]),
      );
    const emit = (obj) =>
      console.log(JSON.stringify(obj, (_, x) => (typeof x === "number" ? +x.toFixed(3) : x)));
    const open = async () => {
      await page.goto("http://localhost:40827/");
      await page.waitForFunction(() => !!window.show);
      await page.evaluate(setup);
    };
    async function measure(op, n, body) {
      const before = await stats();
      const s = await page.evaluate((args) => window.run(args), { op, n, body });
      const after = await stats();
      if (!profiling) {
        delete s.commits;
        delete s.render;
      }
      for (const k of ["LayoutDuration", "RecalcStyleDuration", "ScriptDuration"])
        s[k] = (after[k] - before[k]) * 1000;
      emit({ op, n, ...s });
      return s;
    }
    emit({
      profiling,
      node: process.version,
      chromium: browser.version(),
      esbuild: esbuild.version,
      css: files,
    });
    await open();
    const outlineAX = process.argv.includes("--outline-ax");
    if (outlineAX || process.argv.includes("--outline") || process.argv.includes("--outline-stress")) {
      const rail = 'nav[data-slot="hover-card-trigger"]';
      const menu = '[data-slot="hover-card-content"][role="navigation"]';
      const stress = process.argv.includes("--outline-stress");
      if (outlineAX) await session.send("Accessibility.enable");
      const cases = outlineAX ? [[16, true]] : stress ? [[1000, false]] : [[12, false], [300, false], [16, true]];
      for (const [n, code] of cases) {
        await page.evaluate(({ n, code }) => {
          const messages = make(30);
          const lines = Array.from({ length: 65 }, (_, j) =>
            "const value" + j + " = " + j + " + Math.random();");
          const body = code ? "~~~js\n" + lines.join("\n") + "\n~~~" : "测试正文 ".repeat(35);
          messages.at(-1).content = Array.from({ length: n }, (_, i) =>
            (i % 2 ? "### " : "## ") + "标题 " + i + "\n\n" + body).join("\n\n");
          show(messages);
        }, { n, code });
        await page.waitForFunction(
          ({ rail, n }) => document.querySelectorAll(rail + " button").length === n,
          { rail, n }, { timeout: 5000 },
        );
        await page.waitForTimeout(code ? 1200 : 400);
        if (outlineAX) {
          // 独立采集，避免辅助功能树快照干扰原帧时间测试。
          const assert = require("node:assert/strict");
          const copy = page.locator('[data-message-public-id="target"] .chat-message-meta button[aria-label="Copy"]');
          await page.evaluate(() => {
            navigator.clipboard.writeText = async text => { window.copiedText = text; };
          });
          let previous;
          const snapshot = async op => {
            const { nodes } = await session.send("Accessibility.getFullAXTree");
            const visible = nodes.filter(node => !node.ignored);
            const ids = new Set(visible.map(node => node.nodeId));
            // 每段代码末行的行号和高亮文本都应保留，不能通过隐藏内容满足指标。
            for (const name of ["65", "value64"]) {
              const matches = visible.filter(node => node.role.value === "StaticText" && node.name?.value === name);
              assert.equal(matches.length, n, op + " 缺少 " + name);
            }
            if (previous) {
              const removed = [...previous].filter(id => !ids.has(id)).length;
              const added = ids.size - previous.size + removed;
              emit({ op, nodes: ids.size, removed, added });
              // 允许目录、提示和图标更换，禁止随代码行数成批重建。
              assert.ok(Math.max(removed, added) < 100, op + " 辅助功能节点批量变动");
            }
            previous = ids;
          };
          await snapshot("initial");
          await copy.click();
          await page.waitForFunction(() => window.copiedText === window.messages.at(-1).content, null, { timeout: 3000 });
          await snapshot("copy");
          await page.mouse.move(520, 400);
          await page.waitForTimeout(4500);
          await snapshot("settled");
          await page.locator(rail + " button").nth(10).hover();
          await page.locator(menu).waitFor({ timeout: 3000 });
          await snapshot("open");
          await page.locator(menu + " button").nth(10).click();
          await page.mouse.move(520, 400);
          await page.locator(menu).waitFor({ state: "detached", timeout: 3000 });
          await snapshot("jump");
          await page.mouse.move(0, 0);
          await snapshot("leave");
          return;
        }
        const action = async (op, fn, settle) => {
          const before = await stats();
          await page.evaluate(() => {
            window.outlineSample = {
              row: 0, normalize: 0, area: 0, maxGap: 0, gaps: 0, bodyWrites: 0, enters: 0, scrolls: 0,
              nodes: document.getElementsByTagName("*").length,
            };
            window.bodyObserver = new MutationObserver(records => {
              outlineSample.bodyWrites += records.length;
            });
            bodyObserver.observe(document.body, {attributes:true, attributeFilter:["style"]});
            window.origHit = window.hit;
            window.hit = key => { if (key in outlineSample) outlineSample[key]++; };
            let last;
            const tracked = outlineSample;
            const track = now => {
              if (window.outlineSample !== tracked) return;
              if (last) {
                outlineSample.maxGap = Math.max(outlineSample.maxGap, now-last);
                if (now-last > 25) outlineSample.gaps++;
              }
              last = now;
              requestAnimationFrame(track);
            };
            requestAnimationFrame(track);
          });
          await fn();
          await page.waitForTimeout(settle);
          const s = await page.evaluate(() => {
            bodyObserver.disconnect();
            window.hit = window.origHit;
            const result = window.outlineSample;
            window.outlineSample = null;
            return result;
          });
          const after = await stats();
          for (const k of ["LayoutDuration", "RecalcStyleDuration", "ScriptDuration"])
            s[k] = (after[k]-before[k])*1000;
          emit({ op, n, code, ...s });
          if (s.row || s.normalize) throw Error("目录操作触发历史消息渲染");
          if (s.bodyWrites) throw Error("目录操作修改了 body 样式");
          if (op.startsWith("edge") && (s.scrolls || s.enters !== (op.endsWith("Idle") ? 0 : 1))) {
            throw Error("指针停在半露的标题时，目录自行滚动或切换了目标");
          }
        };
        const buttons = page.locator(rail + " button");
        await action("open", async () => {
          await buttons.last().hover();
          await page.locator(menu).waitFor({timeout:3000});
          if (await page.locator(menu + " button").count() !== n) throw Error("标题数量错误");
        }, 350);
        await action("hover", async () => {
          for (let i = 2; i <= 11; i++) await buttons.nth(n-i).hover();
        }, 160);
        const box = await page.locator(menu + " button").first().evaluate(button => {
          const list = button.parentElement;
          list.addEventListener("scroll", () => window.hit("scrolls"));
          list.addEventListener("mouseover", e => { if (e.target.matches("button")) window.hit("enters"); });
          const { x, y, height } = list.getBoundingClientRect();
          return { x: x + 45, y, height };
        });
        const moveToTitle = offset => page.mouse.move(box.x, box.y + offset);
        const checkPreview = async () => {
          const ok = await page.evaluate(({ rail, menu }) => {
            const marks = document.querySelectorAll(rail + " button[data-preview]");
            const items = document.querySelectorAll(menu + " button[data-preview]");
            return marks.length === 1 && items.length === 1 && items[0].matches(":hover") &&
              marks[0].ariaLabel === items[0].ariaLabel &&
              getComputedStyle(marks[0].firstElementChild).height === "4px";
          }, { rail, menu });
          if (!ok) throw Error("短线与悬停的标题没有同步");
        };
        await action("title", () => moveToTitle(104), 1300);
        await checkPreview();
        await action("titles", async () => {
          for (let i = 0; i < 10; i++) await moveToTitle(i*30 + 14);
        }, 250);
        if (n >= 300) {
          if (stress) await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
          for (const top of [true, false]) {
            await page.mouse.move(box.x, box.y - 10);
            await page.waitForTimeout(400);
            await page.locator(menu + " button").first().evaluate((button, top) => {
              const list = button.parentElement;
              // 让边缘只露出半行，随后只移动一次指针，观察它停住后是否仍在滚动。
              const item = list.children[list.childElementCount - 60];
              const middle = item.getBoundingClientRect().top + item.offsetHeight / 2;
              list.scrollTop += middle - list.getBoundingClientRect().top - (top ? 0 : list.clientHeight);
            }, top);
            await page.waitForTimeout(150);
            await action(top ? "edgeTop" : "edgeBottom", () => moveToTitle(top ? 2 : box.height - 2), 1200);
            await action(top ? "edgeTopIdle" : "edgeBottomIdle", async () => {}, 1000);
            await checkPreview();
          }
          if (stress) await session.send("Emulation.setCPUThrottlingRate", { rate: 1 });
          await moveToTitle(104);
          const list = page.locator(menu + " button").first();
          const scrollTop = await list.evaluate(button => button.parentElement.scrollTop);
          await page.mouse.wheel(0, -120);
          await page.waitForTimeout(400);
          if (await list.evaluate(button => button.parentElement.scrollTop) >= scrollTop) {
            throw Error("菜单滚轮被阻止");
          }
        }
        await action("jump", async () => {
          await page.locator(menu + " button").nth(n-10).click({timeout:3000, delay:80});
        }, 1600);
        const current = await page.evaluate(({n,rail}) => {
          const heading = document.querySelectorAll('[data-chat-assistant-content] [data-chat-markdown-scope] :is(h2,h3)')[n-10];
          const viewport = document.querySelector('[data-slot="message-scroller-viewport"]');
          const pos = heading.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
          const active = document.querySelectorAll(rail+' button')[n-10].getAttribute("aria-current");
          return {pos,active};
        }, {n,rail});
        if (Math.abs(current.pos - 48) > 2 || current.active !== "location") throw Error(JSON.stringify(current));
        const target = page.locator(menu + " button").nth(n-10);
        if (!(await target.evaluate(el => el === document.activeElement))) throw Error("点击后焦点丢失");
        if (n === 12) {
          await page.locator(menu + " button").nth(3).press("Enter");
          await page.waitForFunction(rail => document.querySelectorAll(rail+" button")[3].ariaCurrent === "location", rail, {timeout:2000});
          await page.keyboard.press("Escape");
        } else {
          await page.mouse.click(10, 10);
        }
        await page.locator(menu).waitFor({state:"detached",timeout:3000});
        if (await page.locator(rail + " button[data-preview]").count()) throw Error("关闭时残留预览");
        await open();
      }
      return;
    }
    if (process.argv.includes("--artifacts")) {
      for (const row of await page.evaluate(() => {
        const {createArtifactExtractor, extractArtifactsFromMessages: full} = window.micro;
        const results = [];
        const extract = createArtifactExtractor();
        const check = (messages, actual = extract(messages)) => {
          if (JSON.stringify(actual) !== JSON.stringify(full(messages))) throw Error("增量提取与全量输出不一致");
        };
        for (const n of [500, 1000, 3000]) {
          let items = window.make(n).map(m => ({ ...m, role: "assistant", content: "abc\n".repeat(225) + "\n~~~html\n<div>test</div>\n~~~\n" }));
          const original = extract(items);
          const times = [[], []];
          for (let i = 0; i < 5; i++) {
            items = items.map(m => ({ ...m }));
            items[n-1].content += "a";
            for (const k of (i % 2 ? [1,0] : [0,1])) {
              const fn = k ? extract : full;
              const t = performance.now();
              const actual = fn(items);
              times[k].push(performance.now()-t);
              if (k) {
                check(items, actual);
                if (actual.length !== n || actual[0] !== original[0]) throw Error("旧行未复用");
              }
            }
          }
          results.push({ n, full: times[0], incremental: times[1] });
          const [a, b] = items;
          check([b,a]); check([a,b]); check([{...a, role:"user"},b]); check([a,a,b]);
          for (const patch of [{publicID:"new"}, {runID:"r"}, {updatedAt:"later"}, {content:"~~~html\n<div>x"}, {isStreaming:true}, {isStreaming:false}, {content:"plain"}, {content:"~~~html\nnew\n~~~"}]) {
            Object.assign(a,patch);
            check([a,b]);
          }
          check([]); check([b]);
        }
        return results;
      })) emit(row);
      return;
    }
    async function checkSheet() {
      for (const rows of [10, 100, 300, 3, 2]) {
        const result = await page.evaluate(async (rows) => {
          const width = rows === 3 ? 4 : rows === 2 ? 1003 : 20;
          const text = rows === 3 ? 'a,b\n"c,d",,"e\nf",\nz' : [Array(width).fill("x").join(","), ...Array(rows - 1).fill("x")].join("\n");
          const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
          const start = performance.now();
          window.sheet(url);
          const frame = () => new Promise((done) => requestAnimationFrame(done));
          while (document.querySelectorAll("tr").length !== rows) {
            if (performance.now() - start > 5000) throw Error("CSV 加载超时");
            await frame();
          }
          await frame();
          URL.revokeObjectURL(url);
          const frameMs = performance.now() - start;
          const table = document.querySelector("table");
          for (const row of table.rows) {
            if (Array.from(row.cells).reduce((sum, cell) => sum + cell.colSpan, 0) !== width)
              throw Error("列对齐错误");
          }
          const cells = table.querySelectorAll("td").length;
          if (rows === 3) {
            if (JSON.stringify(Array.from(table.rows[1].cells, c => c.textContent)) !== JSON.stringify(["c,d"," ","e\nf"," "]))
              throw Error("引号、换行或空字段丢失");
          } else if (cells !== width + (rows - 1) * (1 + Math.ceil((width - 1) / 1000))) throw Error("多余的占位单元格");
          return { rows, cells, frameMs };
        }, rows);
        emit(result);
        if (result.frameMs > 1000) break;
      }
    }
    if (process.argv.includes("--sheet")) return await checkSheet();
    if (process.argv.includes("--store")) {
      const file = path.join(web, "features/chat/model/message-trace-detail-store.ts");
      const code = esbuild.transformSync(fs.readFileSync(file, "utf8"), {
        loader: "ts",
        format: "iife",
        globalName: "traceStore",
      }).code;
      probe = code;
      await page.addScriptTag({ url: "/probe.js" });
      for (const count of [0, 10, 100, 500]) {
        const result = await page.evaluate((count) => {
          const { subscribeMessageTraceDetails: subscribe, writeMessageTraceDetail: write } =
            window.traceStore;
          let calls = 0;
          const unsub = Array.from({ length: 100 }, (_, i) => subscribe("m" + i, () => calls++));
          const before = window.written || 0;
          for (let i = before; i < count; i++) {
            const key = "m" + i;
            write(key, { status: "loading" });
            const contentMarkdown = Array.from({ length: 4096 }, (_, j) =>
              String.fromCharCode(65 + ((i + j) % 26)),
            ).join("");
            write(key, { status: "loaded", trace: { events: [{ contentMarkdown }] } });
          }
          window.written = count;
          unsub.forEach((stop) => stop());
          const previous = calls;
          write("sentinel", { status: "failed" });
          return { calls: previous, afterUnsubscribe: calls - previous };
        }, count);
        await session.send("HeapProfiler.collectGarbage");
        const retained = await page.evaluate(
          (count) =>
            Array.from(
              { length: count },
              (_, i) =>
                window.traceStore.readMessageTraceDetail("m" + i)?.trace?.events[0].contentMarkdown.length,
            ).filter((n) => n === 4096).length,
          count,
        );
        emit({ count, ...result, retained, heap: (await stats()).JSHeapUsedSize });
        const expected = {0:0,10:20,100:180,500:0};
        if (result.calls !== expected[count] || result.afterUnsubscribe || retained > 64)
          throw Error("通知范围或冷缓存上限异常");
      }
      await page.evaluate(() => {
        const {subscribeMessageTraceDetails: subscribe, readMessageTraceDetail: read, writeMessageTraceDetail: write, clearMessageTraceDetails: clear} = window.traceStore;
        clear();
        const loaded = {status:"loaded", trace:{events:[{contentMarkdown:"ok"}]}};
        const pending = {status:"loading"};
        const stop = subscribe("active", () => {});
        write("active", loaded);
        write("loading", pending);
        for (let i=0;i<100;i++) write("x"+i, loaded);
        if (read("active") !== loaded || read("loading") !== pending || read("x35") || !read("x36")) throw Error("错误淘汰");
        stop(); stop();
        if (read("active") !== loaded || read("x36")) throw Error("退订后回访错误");
        write("huge", {status:"loaded", trace:{events:[{contentMarkdown:"x".repeat(4000001)}]}});
        if (read("huge") || read("active") !== loaded) throw Error("文本预算失效");
        clear();
        write("loading", loaded, pending);
        if (read("loading")) throw Error("登出后旧请求回写");
        const retry = {status:"loading"};
        write("loading", retry);
        write("loading", loaded, pending);
        if (read("loading") !== retry) throw Error("过期请求覆盖重试");
        write("loading", {status:"failed"}, retry);
        write("loading", pending);
        write("loading", loaded, pending);
        if (read("loading") !== loaded) throw Error("重试失败");
      });
      return;
    }
    if (stream) {
      const { readFileSync } = fs;
      const file = readFileSync(path.join(web, "shared/api/conversation.ts"), "utf8");
      const start = file.indexOf("function extractJSONDocuments(");
      const end = file.indexOf("\n}", start);
      if (start < 0 || end < 0) throw Error("检查流读取器位置");
      const source = esbuild.transformSync(file.slice(start, end + 2), { loader: "ts" }).code;
      probe = source;
      await page.addScriptTag({ url: "/probe.js" });
      for (const row of await page.evaluate(() => {
        const payload = JSON.stringify({ type: "delta", delta: "a".repeat(100000) });
        return [payload.length, 4096, 1024, 256].map((chunk) => {
          let visits = 0;
          function run() {
            const t = performance.now();
            let tail = "",
              count = 0;
            visits = 0;
            for (let i = 0; i < payload.length; i += chunk) {
              const input = tail + payload.slice(i, i + chunk);
              visits += input.length;
              const r = window.extractJSONDocuments(input);
              count += r.documents.length;
              tail = r.remainder;
            }
            if (count !== 1 || tail) throw Error("拆帧失败");
            return performance.now() - t;
          }
          const first = run();
          const ms = Array.from({ length: 5 }, run);
          return { chunk, visits, first, ms };
        });
      }))
        emit(row);
    }
    if (lines) {
      await measure("mount", 10);
      const mark = String.fromCharCode(96).repeat(3);
      const code = (language, text) => mark + language + "\n" + text + "\n" + mark;
      await measure("body", "warm", code("js", "const a = 1;"));
      if (stream) await measure("start", 10);
      await session.send("Profiler.enable");
      for (const n of stream ? [500, 1000, 1500, 2000] : [1000, 2000, 4000]) {
        const value = "a".repeat(n);
        for (const [kind, text] of stream
          ? [["live", mark + "js\n" + value]]
          : [
              ["plain", value],
              ["fence", code("", value)],
              ["js", code("js", value)],
            ]) {
          await session.send("Profiler.start");
          const s = await measure(stream ? "live" : "body", kind + n, text);
          const { profile } = await session.send("Profiler.stop");
          if (kind === "js" || kind === "live") {
            await page.waitForFunction((source) => {
              const code = document.querySelector('[data-message-public-id="target"] pre code');
              return code?.textContent.trim() === source && Array.from(code.querySelectorAll("span")).some(
                (span) => span.style.getPropertyValue("--shiki-dark") || span.style.getPropertyValue("--sdm-c").startsWith("#"),
              );
            }, value, {timeout: 7000});
          }
          const parents = new Map();
          const names = new Map();
          for (const node of profile.nodes) {
            names.set(node.id, node.callFrame.functionName.slice(0, 80) || "<anonymous>");
            for (const id of node.children || []) parents.set(id, node.id);
          }
          const top = profile.nodes
            .filter((x) => x.hitCount && names.get(x.id) !== "(idle)")
            .sort((a, b) => b.hitCount - a.hitCount)
            .slice(0, 3);
          emit({
            kind,
            n,
            top: top.map((node) => {
              const stack = [];
              for (let id = node.id; id && stack.length < 10; id = parents.get(id)) stack.push(names.get(id));
              return [node.hitCount, stack];
            }),
          });
          if (s.maxTask > 500 || s.twoFrames > 800) return;
        }
      }
      await measure("body", "replace", code("js", "a".repeat(3000)));
      await measure("body", "replacement", code("js", "const replacement = 12;"));
      await page.waitForFunction(() =>
        document.querySelector('[data-message-public-id="target"] pre code')?.textContent.trim() === "const replacement = 12;",
      );
      return;
    }
    if (process.argv.includes("--worker")) {
      await measure("mount",10);
      const fence = String.fromCharCode(96).repeat(3);
      const render = body => measure("body", "worker", fence + "js\n" + body + "\n" + fence);
      const code = page.locator('[data-message-public-id="target"] pre code');
      const assert = require("node:assert/strict");
      await page.evaluate(() => {
        window.Worker = class {
          postMessage({code}) {
            window.release = () => this.onmessage({data:{bg:"transparent",fg:"inherit",tokens:[[{content:code}]]}});
          }
          terminate() {}
        };
      });
      await render("a".repeat(1300));
      await page.waitForFunction(()=>window.release !== undefined);
      assert.equal((await code.textContent()).trim(),"a".repeat(1300));
      await render("const newer = 1;");
      await page.evaluate(()=>window.release());
      await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      assert.equal((await code.textContent()).trim(),"const newer = 1;");
      await open();
      await measure("mount",10);
      await page.evaluate(() => {
        window.Worker = class {
          constructor(){window.attempted = true;throw Error("mock CSP");}
        };
      });
      const source = 'const example = "' + "a".repeat(1000) + '";';
      await render(source);
      await page.waitForFunction(()=>window.attempted && document.querySelector('[data-message-public-id="target"] pre code span[style*="--shiki-dark"], [data-message-public-id="target"] pre code span[style*="--sdm-c: #"]'),undefined,{timeout:5000});
      assert.equal((await code.textContent()).trim(),source);
      emit({workerFallback:true, staleIgnored:true});
      return;
    }
    if (process.argv.includes("--actions")) {
      await page.evaluate(()=>{
        window.regression=true;
        window.saves=0;
        const m=window.make(2)[1];
        if (!window.sameMessage(m,{...m}) || window.sameMessage(m,{...m,runID:"next"}) || window.sameMessage(m,{...m,status:"interrupted"}))
          throw Error("消息状态比较失效");
      });
      await measure("mount",30);
      const input = await measure("input",30);
      const busy = await measure("busy",30);
      await measure("idle",30);
      const live = await measure("start",30);
      const delta = await measure("stream",30);
      await measure("end",30);
      const target = page.locator('[data-message-public-id="target"]');
      if (!(await target.innerText()).includes("a".repeat(10))) throw Error("流式末条内容不完整");
      await page.evaluate(() => {
        const tail = {...window.messages.at(-1), status:"interrupted", parentPublicID:"m0"};
        window.show([...window.messages.slice(0,-1),tail]);
      });
      await page.waitForTimeout(100);
      emit({buttons:await target.locator("button").evaluateAll(bs=>bs.map(b=>b.getAttribute("aria-label")))});
      emit({visits: input.visit, busyRows: busy.row, startRows: live.row, deltaRows: delta.row});
      const assert = require("node:assert/strict");
      assert.deepEqual([input.visit, busy.row, live.row, delta.row, delta.normalize], [0,0,1,10,10]);
      const button = name => target.getByRole("button",{name,exact:true});
      const toggleBusy = async flag => {
        await page.evaluate(flag => window.show(window.messages,flag),flag);
        await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      };
      for (const flag of [false,true,false]) {
        await toggleBusy(flag);
        for (const name of ["Edit","Delete","Continue reply"]) assert.equal(await button(name).count(),flag?0:1);
        assert.equal(await button("Copy").count(),1);
      }
      assert.ok((await target.locator("[data-screenshot-only]").first().textContent()).trim());
      await button("Edit").click({force:true,timeout:2000});
      const editor=target.locator("textarea");
      await editor.fill("updated 中文",{timeout:2000});
      await editor.dispatchEvent("compositionstart");
      await editor.press("Enter");
      await editor.dispatchEvent("compositionend");
      assert.equal(await page.evaluate(()=>window.saves),0);
      assert.ok((await editor.inputValue()).includes("中文"));
      await toggleBusy(true);
      assert.ok(await button("Save").isDisabled({timeout:2000}));
      await editor.press("Enter");
      assert.equal(await page.evaluate(()=>window.saves),0);
      await toggleBusy(false);
      await button("Save").click({timeout:2000});
      assert.equal(await page.evaluate(()=>window.saves),1);
      await page.evaluate(()=>window.show(window.messages.map(m=>({...m,status:"success"}))));
      await button("Continue reply").waitFor({state:"detached",timeout:2000});
      emit({actions:"ok"});
      return;
    }
    if (process.argv.includes("--repeat")) {
      await measure("mount", 100);
      for (let i = 0; i < 3; i++) {
        for (const op of ["busy", "idle", "start", "stream", "end", "copy"]) {
          const result = await measure(op, 100);
          if (result.maxTask > 1000) return;
          if (op === "copy" && result.write !== 1) throw Error("模拟剪贴板调用异常");
        }
        // 等待按钮的 1500 ms 复位，防止前次状态干扰后续采样。
        await page.waitForTimeout(1700);
      }
      return;
    }
    for (const x of await page.evaluate(microBench)) emit(x);
    for (const n of profiling ? [10, 100] : [10, 30, 100, 500, 1000]) {
      await open();
      const m = await measure("mount", n);
      if (m.rows !== n) throw Error("行数不符 " + m.rows);
      if (n >= 1000 || m.maxTask > 1500 || m.dom > 80000 || m.twoFrames > 3000) {
        emit({ stop: n });
        break;
      }
      for (let i = 0; i < 5; i++) await measure("input", n);
      await measure("busy", n);
      await measure("idle", n);
      await measure("start", n);
      await measure("stream", n);
      await measure("end", n);
      await measure("scroll", n);
      await measure("copy", n);
    }
    await open();
    await measure("mount", 10);
    const fence = String.fromCharCode(96).repeat(3);
    const code = fence + "js\nconst x = 1;\n" + fence + "\n\n";
    const table = "|a|b|\n|---|---|\n" + "|a|b|\n".repeat(30) + "\n";
    const math = "$$\nx^2 + y^2 = 2\n$$\n\n";
    const nested = "- a\n  - b\n    - c\n\n";
    for (const [key, str] of Object.entries({
      code: code.repeat(25),
      table: table.repeat(10),
      math: math.repeat(25),
      nested: nested.repeat(50),
      mixed: (code + table + math + nested).repeat(8),
      line: fence + "js\n" + "a".repeat(1000) + "\n" + fence,
    })) {
      const s = await measure("body", key, str);
      if (s.maxTask > 1500 || s.twoFrames > 3000) break;
    }
    await open();
    await checkSheet();
    await open();
    for (let i = 0; i <= 20; i++) {
      await page.evaluate((i) => window.show(window.make(30, "cycle" + i + "-")), i);
      await page.waitForTimeout(180);
      if (i % 5 === 0) {
        await session.send("HeapProfiler.collectGarbage");
        const { JSHeapUsedSize, Nodes, JSEventListeners } = await stats();
        emit({ cycle: i, JSHeapUsedSize, Nodes, JSEventListeners });
      }
    }
  } finally {
    clearTimeout(timeout);
    await browser.close();
  }
}
module.exports = { setup, buildFixture(builderModule, entry, plugins) {
  esbuild = builderModule;
  return build(entry, plugins);
} };
if (require.main === module) main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
