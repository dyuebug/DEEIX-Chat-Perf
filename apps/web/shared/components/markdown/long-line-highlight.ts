import type { CodeHighlighterPlugin, HighlightOptions } from "streamdown";

type Result = NonNullable<ReturnType<CodeHighlighterPlugin["highlight"]>>;
type Job = { options: HighlightOptions; done: (result?: Result, fallback?: boolean) => void };

// 单个 WebView 最多一个长行高亮线程。普通代码继续使用原插件和增量语法缓存。
const queue = new Set<Job>();
let worker: Worker | undefined;
let active: Job | undefined;
let watchdog: number | undefined;

function stopWorker() {
  window.clearTimeout(watchdog);
  worker?.terminate();
  worker = undefined;
  active = undefined;
}

function pump() {
  if (active) return;
  const next = queue.values().next().value;
  if (!next) {
    if (!worker) return;
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    // 空闲后释放语法库和主题缓存。
    window.clearTimeout(watchdog);
    watchdog = window.setTimeout(stopWorker, 30_000);
    return;
  }
  queue.delete(next);
  active = next;
  window.clearTimeout(watchdog);
  const fail = (fallback: boolean) => {
    if (active !== next) return;
    stopWorker();
    queueMicrotask(pump);
    next.done(undefined, fallback);
  };
  try {
    worker ??= new Worker(new URL("./highlight-worker.ts", import.meta.url));
    worker.onmessage = ({ data }: MessageEvent<Result>) => {
      if (active !== next) return;
      window.clearTimeout(watchdog);
      active = undefined;
      next.done(data);
      pump();
    };
    worker.onerror = worker.onmessageerror = () => fail(true);
    // 超时的任务保留源码，不能在 UI 线程重放。
    watchdog = window.setTimeout(() => fail(false), 120_000);
    worker.postMessage(next.options);
  } catch {
    fail(true);
  }
}

function hasLongLine(code: string) {
  let start = 0;
  while (code.length - start >= 768) {
    const end = code.indexOf("\n", start);
    if (end < 0 || end - start >= 768) return true;
    start = end + 1;
  }
  return false;
}

export function createLongLineHighlighter(plugin: CodeHighlighterPlugin) {
  const jobs = new Set<Job>();

  const code: CodeHighlighterPlugin = {
    ...plugin,
    highlight(options, callback) {
      if (!callback || typeof Worker === "undefined" || !hasLongLine(options.code)) {
        return plugin.highlight(options, callback);
      }
      // 同一回答中尚未闭合的围栏向后增长时，跳过已过期的排队快照。
      for (const pending of jobs) {
        const old = pending.options;
        if (pending !== active && old.isIncomplete && old.language === options.language && options.code.startsWith(old.code)) {
          jobs.delete(pending);
          queue.delete(pending);
        }
      }
      const job: Job = {
        options,
        done(result, fallback) {
          jobs.delete(job);
          if (result) callback(result);
          if (fallback) {
            // 旧 WebView 或资源加载失败时保留原插件能力，兼容同步缓存命中。
            const cached = plugin.highlight(options, callback);
            if (cached) callback(cached);
          }
        },
      };
      jobs.add(job);
      queue.add(job);
      pump();
      return {
        bg: "transparent",
        fg: "inherit",
        tokens: options.code.split("\n").map((content) => [{ content }]),
      };
    },
  };
  return {
    code,
    dispose() {
      if (active && jobs.has(active)) stopWorker();
      for (const job of jobs) queue.delete(job);
      jobs.clear();
      pump();
    },
  };
}
