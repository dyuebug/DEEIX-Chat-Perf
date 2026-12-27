package conversation

import (
	"fmt"
	"strings"
	"testing"

	model "github.com/DEEIX-AI/DEEIX-Chat/backend/internal/domain/conversation"
	"github.com/DEEIX-AI/DEEIX-Chat/backend/internal/repository"
)

// 仅测已加载轨迹到摘要的转换，数据库与 HTTP 编码均不包含在内。
func BenchmarkAuditTraceSummary(b *testing.B) {
	for _, n := range []int{10, 15, 100, 500, 1000, 3000} {
		b.Run(fmt.Sprintf("items/%d", n), func(b *testing.B) { benchAuditSummary(b, n, 2048, 4096) })
	}
	for _, length := range []int{80, 4096, 65536} {
		b.Run(fmt.Sprintf("think/%d", length), func(b *testing.B) { benchAuditSummary(b, 10, length, 0) })
		b.Run(fmt.Sprintf("tools/%d", length), func(b *testing.B) { benchAuditSummary(b, 10, 0, length) })
	}
}

func benchAuditSummary(b *testing.B, n, thinkSize, toolSize int) {
	original := &model.MessageProcessTrace{Enabled: true, Status: "success"}
	if thinkSize > 0 {
		text := strings.Repeat("言", thinkSize)
		original.UpstreamThink = &model.MessageTraceBlock{ContentMarkdown: text}
		original.Events = append(original.Events, model.MessageTraceEvent{Stage: messageTraceStageThink, ContentMarkdown: text})
	}
	if toolSize > 0 {
		payload := "{\"tool_calls\":[{\"status\":\"success\",\"output\":\"" + strings.Repeat("x", toolSize) + "\"}]}"
		original.Tools = &model.MessageTraceBlock{PayloadJSON: payload}
		original.Events = append(original.Events, model.MessageTraceEvent{Stage: messageTraceStageTool, PayloadJSON: payload})
	}
	items := make([]model.Message, n)
	for i := range items {
		items[i].Role = "assistant"
		items[i].Status = "success"
	}
	b.ReportAllocs()
	for b.Loop() {
		for i := range items {
			items[i].ProcessTrace = original
		}
		SummarizeMessageProcessTraces(items)
		trace := items[n-1].ProcessTrace
		if !trace.DetailOmitted || (thinkSize > 0 && len(trace.UpstreamThink.ContentMarkdown) != 3*traceSummaryThinkRunes) ||
			(toolSize > 0 && strings.Contains(trace.Tools.PayloadJSON, "output")) {
			b.Fatal("invalid summary")
		}
	}
}

// 空存储隔离实际发布函数的 CPU 路径。singleEncode 只作为单次编码成本参考。
func BenchmarkAuditTracePublish(b *testing.B) {
	var registry generationStreamRegistry
	var lease repository.GenerationStreamLease
	cases := []struct {
		name string
		data map[string]any
	}{
		{"delta", map[string]any{"type": "delta", "delta": "1234567890abcdef"}},
		{"think", map[string]any{"type": "upstream_think_delta", "delta": "1234567890abcdef", "status": "running", "roundID": "r1", "eventID": "e1", "stage": "think", "title": "test", "summary": "test"}},
	}
	for _, size := range []int{4096, 65536, 196608} {
		cases = append(cases, struct {
			name string
			data map[string]any
		}{
			fmt.Sprintf("trace%d", size), map[string]any{"type": "process_update", "trace": map[string]any{"payloadJSON": "{\"output\":\"" + strings.Repeat("x", size) + "\"}"}},
		})
	}
	for _, c := range cases {
		b.Run(c.name+"/publish", func(b *testing.B) {
			b.ReportAllocs()
			ctx := b.Context()
			for b.Loop() {
				out, ok := registry.publishWithLease(ctx, lease, c.data)
				if !ok || out["type"] != c.data["type"] || (c.name == "trace196608" && out["payloadTruncated"] != true) {
					b.Fatal("invalid payload")
				}
			}
		})
		b.Run(c.name+"/singleEncode", func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				raw, err := marshalStreamPayload(c.data)
				if err != nil || raw == "" {
					b.Fatal("invalid JSON")
				}
			}
		})
	}
}
