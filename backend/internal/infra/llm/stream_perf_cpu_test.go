package llm

import (
	"fmt"
	"runtime"
	"strings"
	"testing"
	"time"

	portllm "github.com/DEEIX-AI/DEEIX-Chat/backend/internal/ports/llm"
)

// 单独测上游 SSE 解析与合并，不连接真实模型，回调只校验增量长度和数量。
func BenchmarkAuditStreamCPU(b *testing.B) {
	for _, n := range []int{10, 100, 500, 1000, 3000} {
		b.Run(fmt.Sprintf("sse/%d", n), func(b *testing.B) { benchAuditSSE(b, n, 16) })
		b.Run(fmt.Sprintf("parsed/%d", n), func(b *testing.B) {
			event := map[string]any{"type": "response.output_text.delta", "delta": strings.Repeat("a", 16)}
			b.ReportAllocs()
			for b.Loop() {
				var out portllm.GenerateOutput
				var buffers streamTextBuffers
				for range n {
					if err := buffers.applyResponsesStreamEvent(portllm.AdapterOpenAIResponses, "", event, "", &out, nil); err != nil {
						b.Fatal(err)
					}
				}
				if len(out.Text) != n*16 {
					b.Fatal("missing delta")
				}
			}
		})
	}
	for _, n := range []int{100, 500, 1000, 3000} {
		b.Run(fmt.Sprintf("fixed48k/%d", n), func(b *testing.B) { benchAuditSSE(b, n, 48000/n) })
	}
	b.Run("long/1000", func(b *testing.B) { benchAuditSSE(b, 1000, 256) })
}

func auditSSE(n, size int) string {
	return strings.Repeat("data: {\"type\":\"response.output_text.delta\",\"delta\":\""+strings.Repeat("a", size)+"\"}\n\n", n) + "data: [DONE]\n\n"
}

func consumeAuditSSE(s string, n, size int) error {
	var out portllm.GenerateOutput
	count, total := 0, 0
	err := consumeOpenAIGenerateStream(portllm.EndpointResponses, portllm.AdapterOpenAIResponses, strings.NewReader(s), &out, func(event portllm.GenerateStreamEvent) error {
		count++
		total += len(event.Delta)
		return nil
	}, false)
	if err != nil {
		return err
	}
	if len(out.Text) != n*size || total != n*size || count != n {
		return fmt.Errorf("delta mismatch %d %d %d", len(out.Text), count, total)
	}
	return nil
}

func benchAuditSSE(b *testing.B, n, size int) {
	s := auditSSE(n, size)
	b.ReportAllocs()
	for b.Loop() {
		if err := consumeAuditSSE(s, n, size); err != nil {
			b.Fatal(err)
		}
	}
}

// 仅由专项测试显式运行，避免常规单测引入大额合成分配。
func BenchmarkAuditGC(b *testing.B) {
	const n = 3000
	s := auditSSE(n, 16)
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	start := time.Now()
	for i := 0; i < b.N; i++ {
		if err := consumeAuditSSE(s, n, 16); err != nil {
			b.Fatal(err)
		}
	}
	elapsed := time.Since(start)
	runtime.ReadMemStats(&after)
	b.ReportMetric(float64(after.NumGC-before.NumGC)/float64(b.N), "GC/op")
	b.ReportMetric(float64(after.PauseTotalNs-before.PauseTotalNs)/float64(b.N), "STW-ns/op")
	b.ReportMetric(float64(elapsed.Nanoseconds())/float64(b.N), "stream-ns/op")
}
