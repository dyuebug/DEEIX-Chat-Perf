//go:build perfconcurrency

package compact

import (
	"bytes"
	"context"
	"errors"
	"runtime"
	"runtime/pprof"
	"testing"
	"time"

	model "github.com/DEEIX-AI/DEEIX-Chat/backend/internal/domain/conversation"
	"github.com/DEEIX-AI/DEEIX-Chat/backend/internal/infra/config"
	"github.com/DEEIX-AI/DEEIX-Chat/backend/internal/repository"
)

// 隔离会话的返回值，仓储不模拟任何等待。仅首个摘要等待测试门闩。
type auditSnapshotRepo struct{ compactRepositoryStub }

func (*auditSnapshotRepo) GetLatestContextSnapshot(ctx context.Context, id uint) (*model.ContextSnapshot, error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return nil, repository.ErrNotFound
}

func TestAuditCompactionShards(t *testing.T) {
	before := runtime.NumGoroutine()
	svc := newTestService(config.Config{ContextCompactEnabled: true, ContextMaxTurns: 1, ContextCompactPreserve: 1, CompactLLMEnabled: true}, &auditSnapshotRepo{}, nil)
	messages := []model.Message{
		{ID: 1, PublicID: "m1", Role: "user", Content: "first"},
		{ID: 2, PublicID: "m2", ParentMessageID: uintPtr(1), Role: "assistant", Content: "first reply"},
		{ID: 3, PublicID: "m3", ParentMessageID: uintPtr(2), Role: "user", Content: "second"},
		{ID: 4, PublicID: "m4", ParentMessageID: uintPtr(3), Role: "assistant", Content: "second reply"},
		{ID: 5, PublicID: "m5", ParentMessageID: uintPtr(4), Role: "user", Content: "last"},
		{ID: 6, PublicID: "m6", ParentMessageID: uintPtr(5), Role: "assistant", Content: "last reply"},
	}
	entered, release := make(chan struct{}), make(chan struct{})
	svc.SetLLMSummarizer(func(ctx context.Context, name string, _ []model.Message, _ string) (string, error) {
		if name == "holder" {
			close(entered)
			select {
			case <-release:
			case <-ctx.Done():
				return "", ctx.Err()
			}
		}
		return "simulated summary", nil
	})
	run := func(ctx context.Context, id uint, name string) error {
		_, err := svc.MaybeCompactConversation(ctx, MaybeCompactConversationInput{ConversationID: id, Messages: messages, PlatformModelName: name, Force: true})
		return err
	}
	holder := make(chan error, 1)
	go func() { holder <- run(t.Context(), 1, "holder") }()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("summary never entered")
	}
	timer := time.AfterFunc(80*time.Millisecond, func() { close(release) })
	defer timer.Stop()
	start := time.Now()
	if err := run(t.Context(), 2, "control"); err != nil {
		t.Fatal(err)
	}
	other := time.Since(start)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Millisecond)
	defer cancel()
	start = time.Now()
	type result struct {
		err     error
		elapsed time.Duration
	}
	wait := make(chan result, 1)
	go func() {
		err := run(ctx, 65, "collision")
		wait <- result{err, time.Since(start)}
	}()
	<-ctx.Done()
	atDeadline := time.Since(start)
	during := runtime.NumGoroutine()
	var stacks bytes.Buffer
	if err := pprof.Lookup("goroutine").WriteTo(&stacks, 2); err != nil {
		t.Fatal(err)
	}
	locked := 0
	for _, stack := range bytes.Split(stacks.Bytes(), []byte("\n\n")) {
		if bytes.Contains(stack, []byte("MaybeCompactConversation")) && bytes.Contains(stack, []byte("sync.Mutex.Lock")) {
			locked++
		}
	}
	out := <-wait
	err := out.err
	if err != nil && !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	if err := <-holder; err != nil {
		t.Fatal(err)
	}
	t.Logf("other=%v deadline=%v same_slot=%v err=%v goroutines=%d/%d/%d locked=%d", other, atDeadline, out.elapsed, err, before, during, runtime.NumGoroutine(), locked)
}
