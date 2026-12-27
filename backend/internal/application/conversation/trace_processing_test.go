package conversation

import (
	"encoding/json"
	"strings"
	"testing"

	model "github.com/DEEIX-AI/DEEIX-Chat/backend/internal/domain/conversation"
	cachememory "github.com/DEEIX-AI/DEEIX-Chat/backend/internal/infra/cache/memory"
)

func TestTruncateTraceRunesMatchesOriginal(t *testing.T) {
	for _, input := range []string{
		"", "abc", "中文🚀", "\xff\xfex", "日\xff🚀\xc3",
		strings.Repeat("文", 79) + "🚀", strings.Repeat("文", 79) + "\xffx",
		strings.Repeat("x", 80) + "\xff", strings.Repeat("🚀", 65536),
	} {
		runes := []rune(input)
		for _, limit := range []int{0, 1, 2, 80} {
			want := input
			if len(runes) > limit {
				want = string(runes[:limit])
			}
			if got := truncateTraceRunes(input, limit); got != want {
				t.Fatalf("limit %d, input bytes %d: got %q, want %q", limit, len(input), got, want)
			}
		}
	}
}

func TestSummarizeToolEventsRespectsDistinctPayloads(t *testing.T) {
	const first = `{"tool_calls":[{"name":"a","input":"secret"}]}`
	const second = `{"tool_calls":[{"name":"b","output":"secret"}]}`
	trace := &model.MessageProcessTrace{
		Tools: &model.MessageTraceBlock{PayloadJSON: first},
		Events: []model.MessageTraceEvent{
			{Stage: messageTraceStageTool, PayloadJSON: first},
			{Stage: messageTraceStageTool, PayloadJSON: second},
		},
	}
	for _, withBlock := range []bool{true, false} {
		if !withBlock {
			trace.Tools = nil
		}
		summary := summarizeMessageProcessTrace(trace)
		if summary.Events[0].PayloadJSON != `{"tool_calls":[{"name":"a"}]}` ||
			summary.Events[1].PayloadJSON != `{"tool_calls":[{"name":"b"}]}` {
			t.Fatalf("tool event mix-up: %+v", summary.Events)
		}
	}
}

type traceEncodingProbe struct {
	calls int
	value string
}

func (p *traceEncodingProbe) MarshalJSON() ([]byte, error) {
	p.calls++
	return json.Marshal(p.value)
}

func TestGenerationStreamTraceEncodingAndReplayBoundary(t *testing.T) {
	store := cachememory.New()
	registry := newGenerationStreamRegistry(store, defaultGenerationStreamOptions())
	defer registry.close()
	runID := EnsureMessageGenerationRunID("")
	ctx, cleanup := registerTestGeneration(t, registry, runID, 7, "conv_test", nil)
	defer cleanup()

	failed := publishTestGeneration(t, registry, ctx, runID, map[string]any{"type": "process_update", "bad": make(chan int)})
	if _, ok := failed["seq"]; ok || failed["bad"] == nil {
		t.Fatal("failed encoding must return the original event without a sequence")
	}

	const empty = `{"output":"","type":"process_update"}`
	for index, extra := range []int{-1, 0, 1} {
		probe := &traceEncodingProbe{value: strings.Repeat("x", generationStreamMaxPayloadBytes-len(empty)+extra)}
		event := map[string]any{"type": "process_update", "output": probe}
		live := publishTestGeneration(t, registry, ctx, runID, event)
		if probe.calls != 1 || event["seq"] != nil || live["seq"] != int64(index+1) {
			t.Fatalf("extra=%d encodings=%d seq=%v", extra, probe.calls, live["seq"])
		}
		if (live["payloadTruncated"] == true) != (extra > 0) || (live["output"] == nil) != (extra > 0) {
			t.Fatalf("unexpected truncation at boundary %+d", extra)
		}
		records, err := store.ListGenerationStreamEvents(ctx, runID, 8)
		if err != nil || len(records) != index+1 {
			t.Fatalf("records=%d err=%v", len(records), err)
		}
		delete(live, "seq")
		raw, err := json.Marshal(live)
		if err != nil || string(raw) != records[index].PayloadJSON {
			t.Fatalf("live and replay diverged at boundary %+d", extra)
		}
	}
}
