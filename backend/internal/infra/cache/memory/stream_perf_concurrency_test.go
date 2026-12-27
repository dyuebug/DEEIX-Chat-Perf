package memory

import (
	"context"
	"github.com/DEEIX-AI/DEEIX-Chat/backend/internal/repository"
	"strconv"
	"testing"
	"time"
)

// 只测读取已存在的末条，避免把网络、订阅等待和预填开销算入读取。
func BenchmarkAuditTail(b *testing.B) {
	for _, n := range []int{10, 100, 500, 1000, 1024, 8192} {
		b.Run(strconv.Itoa(n), func(b *testing.B) {
			c := New()
			ctx := context.Background()
			lease := repository.GenerationStreamLease{RunID: "r", ExecutionID: "x", UserID: 1, ConversationPublicID: "c"}
			if ok, err := c.ClaimGenerationStream(ctx, lease, time.Minute, time.Hour); !ok || err != nil {
				b.Fatal("claim", err)
			}
			key := "r"
			for i := 0; i < n; i++ {
				input := repository.GenerationStreamAppend{PayloadJSON: "{}"}
				if n == 8192 {
					key = "active_events_v1"
					if _, err := c.AppendActiveGenerationEvent(ctx, input, 8192, time.Hour); err != nil {
						b.Fatal(err)
					}
				} else if _, ok, err := c.AppendGenerationStreamEvent(ctx, lease, input, 1024, time.Hour); !ok || err != nil {
					b.Fatal("append", err)
				}
			}
			after := strconv.Itoa(n - 1)
			b.ReportAllocs()
			for b.Loop() {
				items, err := c.ReadGenerationStreamEvents(ctx, key, after, time.Second, 32)
				if err != nil || len(items) != 1 || items[0].Seq != int64(n) {
					b.Fatal("read", err)
				}
			}
		})
	}
}
