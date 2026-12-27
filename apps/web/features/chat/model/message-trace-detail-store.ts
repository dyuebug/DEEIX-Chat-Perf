import type { ChatMessageProcessTrace } from "@/features/chat/types/messages";

/** Full trace of a message whose list entry only carries a summary. */
export type MessageTraceDetail =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "loaded"; trace: ChatMessageProcessTrace | undefined };

// 只限制已离开视图的详情。保留正在展示的结果及在途请求的去重标记。
const details = new Map<string, MessageTraceDetail>();
const listeners = new Map<string, Set<() => void>>();
const cold = new Map<string, number>();
const MAX_COLD_ENTRIES = 64;
const MAX_COLD_CHARS = 4_000_000;
let coldChars = 0;

function forgetCold(key: string) {
  coldChars -= cold.get(key) ?? 0;
  cold.delete(key);
}

function retainCold(key: string) {
  const detail = details.get(key);
  if (!detail || detail.status === "loading" || listeners.has(key)) return;
  // 按主要文本字段估算，避免为统计内存再次串行化整个轨迹。
  const trace = detail.status === "loaded" ? detail.trace : undefined;
  let size = 0;
  for (const block of [trace?.process, trace?.tools, trace?.upstreamThink]) {
    if (!block) continue;
    size += block.contentMarkdown.length + (block.payloadJson?.length ?? 0);
    for (const segment of block.contentSegments ?? []) size += segment.length;
  }
  for (const event of trace?.events ?? []) {
    size += event.contentMarkdown.length + (event.payloadJson?.length ?? 0);
  }
  if (size > MAX_COLD_CHARS) {
    details.delete(key);
    return;
  }
  cold.set(key, size);
  coldChars += size;
  while (cold.size > MAX_COLD_ENTRIES || coldChars > MAX_COLD_CHARS) {
    const oldest = cold.keys().next().value;
    if (oldest === undefined) break;
    forgetCold(oldest);
    details.delete(oldest);
  }
}

export function clearMessageTraceDetails() {
  details.clear();
  cold.clear();
  coldChars = 0;
  for (const group of listeners.values()) {
    for (const listener of group) listener();
  }
}

export function readMessageTraceDetail(key: string): MessageTraceDetail | undefined {
  return details.get(key);
}

export function writeMessageTraceDetail(key: string, detail: MessageTraceDetail, pending?: MessageTraceDetail) {
  if (pending && details.get(key) !== pending) return;
  forgetCold(key);
  details.set(key, detail);
  retainCold(key);
  for (const listener of listeners.get(key) ?? []) listener();
}

export function subscribeMessageTraceDetails(key: string, listener: () => void) {
  const group = listeners.get(key) ?? new Set<() => void>();
  group.add(listener);
  listeners.set(key, group);
  forgetCold(key);
  return () => {
    if (!group.delete(listener) || group.size > 0) return;
    listeners.delete(key);
    retainCold(key);
  };
}
