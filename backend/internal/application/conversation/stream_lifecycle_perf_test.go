//go:build perfconcurrency

package conversation

import (
	"flag"
	"runtime"
	"testing"
	"time"

	cachememory "github.com/DEEIX-AI/DEEIX-Chat/backend/internal/infra/cache/memory"
)

var streamAuditDuration = flag.Duration("stream-audit-duration", 0, "duration of the isolated generation lifecycle soak")

// 只缩短测试缓存的保留期。真实关闭与回放清理逻辑照常运行，不主动触发 GC。
func TestAuditRepeatedStreamLifecycle(t *testing.T) {
	if *streamAuditDuration <= 0 {
		t.Skip("set -stream-audit-duration to opt in")
	}
	store := cachememory.New()
	options := defaultGenerationStreamOptions()
	options.Retention = time.Second
	registry := newGenerationStreamRegistry(store, options)
	start := time.Now()
	var n int
	sample := func() {
		registry.mu.Lock()
		active := len(registry.active)
		registry.mu.Unlock()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		t.Logf("elapsed=%v runs=%d active=%d goroutines=%d heap=%d gc=%d", time.Since(start).Round(time.Millisecond), n, active, runtime.NumGoroutine(), m.HeapAlloc, m.NumGC)
		if active != 0 {
			t.Fatal("active run after finish")
		}
	}
	sample()
	defer func() { registry.close(); sample() }()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for time.Since(start) < *streamAuditDuration {
		<-ticker.C
		id := EnsureMessageGenerationRunID("")
		ctx, cleanup := registerTestGeneration(t, registry, id, 7, "synthetic", nil)
		publishTestGeneration(t, registry, ctx, id, map[string]any{"type": "delta", "delta": "sample"})
		_, events, unsubscribe, ok := registry.subscribeStore(ctx, store, 7, id, 0, true)
		if !ok {
			cleanup()
			t.Fatal("failed to resume")
		}
		unsubscribe()
		select {
		case _, open := <-events:
			if open {
				cleanup()
				t.Fatal("unexpected unread event")
			}
		case <-time.After(2 * time.Second):
			cleanup()
			t.Fatal("reader still active after unsubscribe")
		}
		if n%2 == 0 && !registry.cancel(ctx, 7, id) {
			cleanup()
			t.Fatal("cancel rejected")
		}
		publishTestGeneration(t, registry, ctx, id, map[string]any{"type": "completed"})
		cleanup()
		n++
		if n%100 == 0 {
			sample()
		}
	}
}
