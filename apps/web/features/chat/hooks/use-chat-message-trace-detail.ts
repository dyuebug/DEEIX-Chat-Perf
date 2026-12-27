"use client";

import * as React from "react";

import { mapProcessTrace } from "@/features/chat/model/chat-thread";
import {
  clearMessageTraceDetails,
  readMessageTraceDetail,
  subscribeMessageTraceDetails,
  writeMessageTraceDetail,
} from "@/features/chat/model/message-trace-detail-store";
import type { ChatMessageProcessTrace } from "@/features/chat/types/messages";
import { getMessageProcessTrace } from "@/shared/api/conversation";
import { resolveAccessToken } from "@/shared/auth/resolve-access-token";
import { SESSION_CLEARED_EVENT } from "@/shared/auth/session";

/**
 * The message list sends finished runs as a summary (thinking cut short, no tool inputs or
 * outputs). Load on expansion and deduplicate while pending or cached.
 */
export function useChatMessageTraceDetail(messagePublicID: string | undefined, trace: ChatMessageProcessTrace | undefined) {
  const key = messagePublicID?.trim() ?? "";
  const omitted = Boolean(key && trace?.detailOmitted);
  const subscribe = React.useCallback(
    (listener: () => void) => omitted ? subscribeMessageTraceDetails(key, listener) : () => {},
    [key, omitted],
  );
  const detail = React.useSyncExternalStore(
    subscribe,
    () => (omitted ? readMessageTraceDetail(key) : undefined),
    (): undefined => undefined,
  );

  const loadDetail = React.useCallback(() => {
    const status = readMessageTraceDetail(key)?.status;
    if (!omitted || status === "loading" || status === "loaded") {
      return;
    }
    // 相同函数只注册一次，登出时移除。旧请求只能完成自己的占位项。
    window.addEventListener(SESSION_CLEARED_EVENT, clearMessageTraceDetails, { once: true });
    const pending = { status: "loading" } as const;
    writeMessageTraceDetail(key, pending);
    void (async () => {
      try {
        const token = await resolveAccessToken();
        if (!token) {
          writeMessageTraceDetail(key, { status: "failed" }, pending);
          return;
        }
        const full = await getMessageProcessTrace(token, key);
        writeMessageTraceDetail(key, { status: "loaded", trace: mapProcessTrace(full) }, pending);
      } catch {
        writeMessageTraceDetail(key, { status: "failed" }, pending);
      }
    })();
  }, [key, omitted]);

  return {
    trace: detail?.status === "loaded" ? (detail.trace ?? trace) : trace,
    detailPending: omitted && detail?.status !== "loaded",
    detailFailed: detail?.status === "failed",
    loadDetail,
  };
}
