package llm

import (
	"context"
	"errors"
	"io"
	"slices"
	"strings"
	"testing"

	portllm "github.com/DEEIX-AI/DEEIX-Chat/backend/internal/ports/llm"
)

func TestResponsesStreamMixedText(t *testing.T) {
	input := strings.Join([]string{
		`data: {"type":"response.output_text.delta","delta":"你"}`,
		`data: {"type":"response.reasoning_text.delta","delta":"旧"}`,
		`data: {"type":"response.reasoning_text.delta","delta":"值"}`,
		`data: {"type":"response.reasoning_summary_text.delta","delta":"摘"}`,
		`data: {"type":"response.output_item.done","item":{"type":"reasoning","text":"新值","encrypted_content":"token"}}`,
		`data: {"type":"response.reasoning_text.delta","delta":"想法"}`,
		`data: {"type":"response.reasoning_summary_text.delta","delta":"要"}`,
		`data: {"type":"response.reasoning_text.done","text":"新值想法"}`,
		`data: {"type":"response.output_text.done","text":"你"}`,
		`data: {"type":"response.output_text.done","text":"好"}`,
		`data: {"type":"response.refusal.delta","delta":"!"}`,
		`data: {"type":"response.refusal.done","refusal":"!"}`,
		`data: {"type":"response.completed","response":{"id":"final","output_text":"你好!"}}`,
		`data: [DONE]`,
	}, "\n\n")
	out := portllm.GenerateOutput{Text: "前缀"}
	var steps []string
	err := consumeOpenAIGenerateStream(portllm.EndpointResponses, portllm.AdapterOpenAIResponses, strings.NewReader(input), &out, func(e portllm.GenerateStreamEvent) error {
		if e.Reasoning != nil {
			steps = append(steps, e.Reasoning.Text)
		} else {
			steps = append(steps, e.Delta)
		}
		return nil
	}, false)
	if err != nil || !slices.Equal(steps, []string{"你", "旧", "值", "摘", "想法", "要", "!"}) {
		t.Fatalf("unexpected stream events %v, err=%v", steps, err)
	}
	if out.Text != "前缀你好!" || out.ResponseID != "final" || out.Reasoning == nil ||
		out.Reasoning.Text != "新值想法" || out.Reasoning.Summary != "摘要" || out.Reasoning.EncryptedContent != "token" {
		t.Fatalf("unexpected output %#v, reasoning %#v", out, out.Reasoning)
	}
}

func TestResponsesStreamKeepsPartialTextOnCancel(t *testing.T) {
	var out portllm.GenerateOutput
	var snapshots []string
	input := strings.Repeat("data: {\"type\":\"response.output_text.delta\",\"delta\":\"a\"}\n\n", 5)
	err := consumeOpenAIGenerateStream(portllm.EndpointResponses, portllm.AdapterOpenAIResponses, strings.NewReader(input), &out, func(e portllm.GenerateStreamEvent) error {
		snapshots = append(snapshots, out.Text)
		if len(snapshots) == 3 {
			return context.Canceled
		}
		return nil
	}, false)
	if !errors.Is(err, context.Canceled) || out.Text != "aaa" || !slices.Equal(snapshots, []string{"a", "aa", "aaa"}) {
		t.Fatalf("partial snapshots %q, text %q, err=%v", snapshots, out.Text, err)
	}
}

// 各协议通过真实 SSE 入口处理相同的 3000 段正文。
func BenchmarkStreamTextAdapters(b *testing.B) {
	const n = 3000
	const delta = "0123456789abcdef"
	for _, tc := range []struct {
		name, payload string
		read          func(io.Reader, *portllm.GenerateOutput, func(portllm.GenerateStreamEvent) error) error
	}{
		{"chat", `{"choices":[{"delta":{"content":"0123456789abcdef"}}]}`, func(r io.Reader, out *portllm.GenerateOutput, onEvent func(portllm.GenerateStreamEvent) error) error {
			return consumeOpenAIGenerateStream(portllm.EndpointChatCompletions, portllm.AdapterOpenAIChatCompletions, r, out, onEvent, false)
		}},
		{"anthropic", `{"type":"content_block_delta","delta":{"type":"text_delta","text":"0123456789abcdef"}}`, func(r io.Reader, out *portllm.GenerateOutput, onEvent func(portllm.GenerateStreamEvent) error) error {
			return consumeAnthropicStream(r, out, onEvent, anthropicToolClassifier{})
		}},
		{"gemini", `{"candidates":[{"content":{"parts":[{"text":"0123456789abcdef"}]}}]}`, consumeGeminiStream},
		{"interactions", `{"event_type":"step.delta","delta":{"type":"text","text":"0123456789abcdef"}}`, consumeGeminiInteractionStream},
	} {
		b.Run(tc.name, func(b *testing.B) {
			raw := strings.Repeat("data: "+tc.payload+"\n\n", n)
			want := strings.Repeat(delta, n)
			b.ReportAllocs()
			for b.Loop() {
				var out portllm.GenerateOutput
				count := 0
				err := tc.read(strings.NewReader(raw), &out, func(e portllm.GenerateStreamEvent) error {
					if e.Delta != delta {
						b.Fatalf("unexpected delta %q", e.Delta)
					}
					count++
					return nil
				})
				if err != nil || count != n || out.Text != want {
					b.Fatalf("events=%d, output bytes=%d, err=%v", count, len(out.Text), err)
				}
			}
		})
	}
}
