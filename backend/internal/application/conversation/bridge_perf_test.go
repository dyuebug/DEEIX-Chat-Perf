package conversation

import (
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/DEEIX-AI/DEEIX-Chat/backend/internal/infra/cache/memory"
)

var bridgeAudit = flag.Bool("deeix-audit-bridge", false, "serve synthetic loopback streams for the audit script")

// 仅用于本地组件实验。真实注册表和缓存，模拟上游、响应外壳和终态 DTO。
func TestAuditBridgeStream(t *testing.T) {
	if !*bridgeAudit {
		t.Skip("opt-in loopback test")
	}
	done := make(chan struct{})
	var once sync.Once
	mux := http.NewServeMux()
	mux.HandleFunc("POST /done", func(w http.ResponseWriter, r *http.Request) { once.Do(func() { close(done) }) })
	mux.HandleFunc("GET /stream", func(w http.ResponseWriter, r *http.Request) {
		n, err := strconv.Atoi(r.URL.Query().Get("n"))
		if err != nil || n < 1 || n > 3000 {
			http.Error(w, "bad size", 400)
			return
		}
		paced := r.URL.Query().Get("pace") == "1"
		run := fmt.Sprintf("audit-%d-%t", n, paced)
		reg := newGenerationStreamRegistry(memory.New(), defaultGenerationStreamOptions())
		defer reg.close()
		ctx, release, ok := reg.acquireRun(r.Context())
		if !ok {
			http.Error(w, "lifecycle", 500)
			return
		}
		defer release()
		if err := reg.register(ctx, run, 1, "audit-chat", nil); err != nil {
			http.Error(w, "claim", 500)
			return
		}
		defer reg.finish(ctx, run)
		w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
		w.Header().Set("X-Request-ID", run)
		delta := "模拟0123456789"
		if n == 30 || n == 300 {
			delta = strings.Repeat(delta, 3000/n)
		}
		bytes, deltaBytes := 0, 0
		var publish, send time.Duration
		start := time.Now()
		emit := func(payload map[string]any) bool {
			before := time.Now()
			event, owned := reg.publish(ctx, run, payload)
			if !owned {
				return false
			}
			midway := time.Now()
			publish += midway.Sub(before)
			b, e := json.Marshal(event)
			if e != nil {
				return false
			}
			size, e := w.Write(append(b, '\n'))
			if e != nil {
				return false
			}
			w.(http.Flusher).Flush()
			bytes += size
			send += time.Since(midway)
			return true
		}
		for i := 0; i < n; i++ {
			if !emit(map[string]any{"type": "delta", "delta": delta}) {
				return
			}
			if paced && i%5 == 4 {
				select {
				case <-ctx.Done():
					return
				case <-time.After(12 * time.Millisecond):
				}
			}
		}
		deltaBytes = bytes
		if !emit(map[string]any{"type": "completed", "data": map[string]any{"content": strings.Repeat(delta, n)}}) {
			return
		}
		report, _ := json.Marshal(map[string]any{"id": run, "publishUs": publish.Microseconds(), "marshalWriteFlushUs": send.Microseconds(), "serverUs": time.Since(start).Microseconds(), "deltaBytes": deltaBytes, "totalBytes": bytes})
		fmt.Println("AUDIT", string(report))
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	fmt.Println("BRIDGE", srv.URL)
	select {
	case <-done:
	case <-time.After(75 * time.Second):
		t.Error("browser timed out")
	}
}
