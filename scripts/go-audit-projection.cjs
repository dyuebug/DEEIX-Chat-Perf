// 只执行本地仓库中临时/恢复两条路径的回调，不启动 React 或网络。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require(process.argv[2] || "esbuild");
const read = (name) => fs.readFileSync(path.join(__dirname, "../apps/web/features/chat/hooks", name), "utf8");

function part(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert(from >= 0 && to > from && source.lastIndexOf(start) === from, start);
  return source.slice(from, to);
}

const temp = read("use-chat-temporary-runtime.ts");
const resume = read("use-chat-data.ts");
function factory(setup, callbacks) {
  const code = esbuild.transformSync(`
    let closed = false, streamedAssistantText = "";
    const assistantID = "tail", conversationID = "conv", pendingRunID = "run";
    const resumedTextByRun = {}, messagesRef = {current: state.messages};
    const React = {useCallback: fn => fn};
    const setResumingActivityLabel = () => {};
    const setMessages = next => { state.messages = next; };
    const setState = update => { state = update(state); };
    ${setup}
    return {current: () => state, ${callbacks}};
  `, { loader: "ts", target: "es2022" }).code;
  return new Function("state", "controller", code);
}

const temporary = factory(
  part(temp, "const replaceMessages = React.useCallback", "const replaceMessageTail ="),
  part(temp, "onDelta: (delta) => {", "onRagSearch:"),
);
const recovery = factory(
  part(resume, "const isResumeInactive =", "resumedTextByRun[pendingRunID] = baseContent;"),
  part(resume, "onTextSnapshot: (content) => {", "onProcessUpdate:"),
);
const deltas = Array.from({ length: 1000 }, (_, i) => String(i).padStart(16, "0"));
function measure(create, size, counted = false) {
  let visits = 0;
  class Counted extends Array {
    map(fn) {
      return super.map((...args) => {
        visits++;
        return fn(...args);
      });
    }
  }
  const messages = (counted ? Counted : Array).from({ length: size }, (_, i) =>
    i === size - 1
      ? { id: "tail", role: "assistant", status: "pending", runID: "run", content: "" }
      : { id: String(i), role: "assistant", status: "completed", runID: String(i), content: "history" },
  );
  const controller = new AbortController();
  const handlers = create({ conversationPublicID: "conv", messages }, controller);
  handlers.onTextSnapshot?.("base");
  visits = 0;
  const start = performance.now();
  for (const delta of deltas) handlers.onDelta(delta);
  const elapsed = performance.now() - start;
  if (counted) assert.equal(visits, size * deltas.length);
  const result = handlers.current().messages;
  assert.equal(result.length, size);
  for (let i = 0; i < size - 1; i++) assert.equal(result[i], messages[i]);
  assert.equal(result.at(-1).content, (create === recovery ? "base" : "") + deltas.join(""));
  if (create === recovery) {
    controller.abort();
    handlers.onDelta("ignored");
    assert.equal(handlers.current().messages, result);
    const other = { conversationPublicID: "other", messages };
    const stale = create(other, new AbortController());
    stale.onDelta("ignored");
    assert.equal(stale.current(), other);
  }
  return { elapsed, visits };
}
console.log(process.version, "esbuild", esbuild.version);
for (const [name, create] of Object.entries({ temporary, recovery })) {
  measure(create, 500);
  for (const size of [10, 100, 500, 1000, 3000]) {
    const times = Array.from({ length: 5 }, () => measure(create, size).elapsed).sort((a, b) => a - b);
    console.log(name, size, "median_ms", times[2].toFixed(3), "visits", measure(create, size, true).visits);
  }
}
