//go:build perfstorage

package conversation

import (
	"context"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	domain "github.com/DEEIX-AI/DEEIX-Chat/backend/internal/domain/conversation"
	"github.com/DEEIX-AI/DEEIX-Chat/backend/internal/infra/config"
	"github.com/DEEIX-AI/DEEIX-Chat/backend/internal/infra/persistence/models"
	"github.com/DEEIX-AI/DEEIX-Chat/backend/internal/infra/persistence/sqlite"
	"github.com/DEEIX-AI/DEEIX-Chat/backend/internal/repository"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

// 只在独立仓储实验中拦截查询。不要在真实客户端记录展开后的 SQL。
type auditStorageLog struct {
	logger.Interface
	queries []string
}

func (l *auditStorageLog) Trace(_ context.Context, _ time.Time, fc func() (string, int64), _ error) {
	s, _ := fc()
	l.queries = append(l.queries, s)
}

// TestAuditStorage 仅显式启用，在临时文件中应用项目 SQLite 初始化和迁移。
func TestAuditStorage(t *testing.T) {
	if testing.Short() {
		t.Skip("skip storage profile")
	}
	ctx := t.Context()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	cfg := config.Config{SQLitePath: filepath.Join(t.TempDir(), "audit.db"), SQLiteMaxOpenConns: 1, SQLiteBusyTimeoutMS: 5000, SQLiteCacheSizeKB: 20480, SQLiteMmapSizeBytes: 268435456, SQLiteSynchronous: "NORMAL", SQLiteTempStore: "MEMORY"}
	db, err := sqlite.New(cfg)
	check(err)
	pool, err := db.DB()
	check(err)
	defer pool.Close()
	for _, stmt := range []string{"select sqlite_version()", "pragma journal_mode", "pragma busy_timeout", "pragma wal_autocheckpoint", "pragma synchronous"} {
		var v string
		check(pool.QueryRowContext(ctx, stmt).Scan(&v))
		t.Logf("%s=%s", stmt, v)
	}
	repo := NewRepo(db.Session(&gorm.Session{Logger: logger.Discard}))
	trace := &auditStorageLog{Interface: logger.Discard}
	observed := NewRepo(db.Session(&gorm.Session{Logger: trace}))
	run := func(n int, name string, f func(*Repo) error) {
		trace.queries = nil
		check(f(observed))
		samples := make([]int64, 5)
		for i := range samples {
			start := time.Now()
			for range 5 {
				check(f(repo))
			}
			samples[i] = time.Since(start).Microseconds() / 5
		}
		slices.Sort(samples)
		t.Logf("n=%d %s median_us=%d sql=%d", n, name, samples[2], len(trace.queries))
		if n != 3000 {
			return
		}
		for i, q := range trace.queries {
			var plan []struct{ Detail string }
			check(db.Raw("EXPLAIN QUERY PLAN " + q).Scan(&plan).Error)
			t.Logf("%s-%d %v", name, i, plan)
		}
	}
	makeConv := func(user uint, id int) uint {
		key := fmt.Sprintf("test-%d-%d", user, id)
		row := models.Conversation{UserID: user, PublicID: key, SessionKey: key, Title: key, Status: "active"}
		check(db.Create(&row).Error)
		return row.ID
	}
	id := makeConv(1, 1)
	body := strings.Repeat("a", 1024)
	last := 0
	for _, n := range []int{10, 100, 500, 1000, 3000} {
		batch := make([]models.Message, 0, n-last)
		for i := last + 1; i <= n; i++ {
			row := models.Message{ConversationID: id, UserID: 1, PublicID: fmt.Sprintf("a%d", i), Role: "assistant", Content: body}
			if i > 1 {
				parent := uint(i - 1)
				row.ParentMessageID = &parent
			}
			batch = append(batch, row)
		}
		check(db.CreateInBatches(batch, 100).Error)
		last = n
		run(n, "tail", func(r *Repo) error {
			rows, count, err := r.ListRecentMessages(ctx, id, 30)
			if err == nil && (count != int64(n) || len(rows) != min(30, n) || rows[len(rows)-1].ID != uint(n)) {
				t.Fatal("bad tail")
			}
			return err
		})
		for _, q := range trace.queries {
			if strings.Contains(q, " OFFSET ") || (n < 30 && strings.Contains(strings.ToUpper(q), "COUNT(")) {
				t.Fatalf("unexpected tail scan: %s", q)
			}
		}
		run(n, "before", func(r *Repo) error { _, _, err := r.ListMessagesBeforeID(ctx, id, uint(n), 30); return err })
		run(n, "missing", func(r *Repo) error { _, err := r.ListConversationsForSearch(ctx, 1, 0, 21, "absent"); return err })
		run(n, "ancestors", func(r *Repo) error { _, err := r.ListMessageAncestors(ctx, id, uint(n), min(n, 256)); return err })
		trace.queries = nil
		subtree, err := collectMessageSubtreeIDs(observed.db, id, 2)
		check(err)
		if len(subtree) != n-1 {
			t.Fatal("unexpected subtree size")
		}
		// 只读对照，保持原条件，限定现有父索引。仅在合成库中运行。
		candidate := strings.Replace(trace.queries[0], "FROM chat_messages m", "FROM chat_messages m INDEXED BY idx_chat_messages_parent_message_id", 1)
		if candidate == trace.queries[0] {
			t.Fatal("check CTE source")
		}
		var originalUS, candidateUS []int64
		for range 5 {
			start := time.Now()
			_, err = collectMessageSubtreeIDs(repo.db, id, 2)
			check(err)
			originalUS = append(originalUS, time.Since(start).Microseconds())
			var alternative []uint
			start = time.Now()
			check(repo.db.Raw(candidate).Scan(&alternative).Error)
			candidateUS = append(candidateUS, time.Since(start).Microseconds())
			slices.Sort(subtree)
			slices.Sort(alternative)
			if !slices.Equal(subtree, alternative) {
				t.Fatal("subtree mismatch")
			}
		}
		slices.Sort(originalUS)
		slices.Sort(candidateUS)
		t.Logf("n=%d subtree_us=%d parent_index_us=%d", n, originalUS[2], candidateUS[2])
		if n == 3000 {
			var plan []struct{ Detail string }
			check(db.Raw("EXPLAIN QUERY PLAN " + trace.queries[0]).Scan(&plan).Error)
			t.Logf("subtree %v", plan)
			if !slices.ContainsFunc(plan, func(row struct{ Detail string }) bool {
				return strings.Contains(row.Detail, "parent_message_id=?")
			}) {
				t.Fatal("recursive step did not seek children by parent ID")
			}
			plan = nil
			check(db.Raw("EXPLAIN QUERY PLAN " + candidate).Scan(&plan).Error)
			t.Logf("alternative %v", plan)
		}
	}
	for _, size := range []int{10, 100, 500, 1000, 2000} {
		key := fmt.Sprintf("fork%d", size)
		target := &domain.Conversation{UserID: 1, PublicID: key, SessionKey: key, Title: key, Status: "active"}
		input := repository.CreateForkedConversationInput{SourceConversationID: id, Conversation: target}
		for i := 1; i <= size; i++ {
			msg := repository.ForkConversationMessage{SourceMessageID: uint(i), Message: domain.Message{PublicID: fmt.Sprintf("%s-%d", key, i), Role: "assistant", Content: body}}
			if i > 1 {
				p := uint(i - 1)
				msg.SourceParentMessageID = &p
			}
			input.Messages = append(input.Messages, msg)
		}
		first := make(chan struct{})
		var once sync.Once
		callback := "audit:fork" + key
		check(db.Callback().Create().After("gorm:create").Register(callback, func(tx *gorm.DB) {
			if tx.Statement.Table == "chat_messages" {
				once.Do(func() { close(first) })
			}
		}))
		stats := pool.Stats()
		start := time.Now()
		completed := make(chan error, 1)
		go func() { completed <- repo.CreateForkedConversation(ctx, input) }()
		select {
		case <-first:
		case err := <-completed:
			check(err)
			t.Logf("fork n=%d completed before concurrent read could start", size)
			check(db.Callback().Create().Remove(callback))
			continue
		}
		readStart := time.Now()
		_, readErr := repo.GetMessageByID(ctx, id, 1)
		read := time.Since(readStart)
		check(<-completed)
		check(readErr)
		after := pool.Stats()
		t.Logf("fork n=%d both_us=%d read_us=%d waits=%d pool_wait_us=%d", size, time.Since(start).Microseconds(), read.Microseconds(), after.WaitCount-stats.WaitCount, (after.WaitDuration - stats.WaitDuration).Microseconds())
		check(db.Callback().Create().Remove(callback))
	}
	check(db.Model(&models.Conversation{}).Where("id = ?", id).UpdateColumn("message_count", 3000).Error)
	started := make(chan struct{})
	var once sync.Once
	check(db.Callback().Row().Before("gorm:row").Register("audit:delete", func(tx *gorm.DB) {
		if strings.Contains(tx.Statement.SQL.String(), "WITH RECURSIVE subtree") {
			once.Do(func() { close(started) })
		}
	}))
	stats := pool.Stats()
	start := time.Now()
	completed := make(chan error, 1)
	go func() {
		count, err := repo.DeleteMessageAndReparentChildren(ctx, 1, id, 2)
		if err == nil && count != 1 {
			err = fmt.Errorf("expected 1 reparent, got %d", count)
		}
		completed <- err
	}()
	select {
	case <-started:
		readStart := time.Now()
		_, readErr := repo.GetMessageByID(ctx, id, 3000)
		readUS := time.Since(readStart).Microseconds()
		check(<-completed)
		check(readErr)
		after := pool.Stats()
		t.Logf("delete both_us=%d read_us=%d waits=%d pool_wait_us=%d", time.Since(start).Microseconds(), readUS, after.WaitCount-stats.WaitCount, (after.WaitDuration - stats.WaitDuration).Microseconds())
	case err := <-completed:
		check(err)
		t.Log("delete completed before concurrent read")
	}
	check(db.Callback().Row().Remove("audit:delete"))
	child, err := repo.GetMessageByID(ctx, id, 3)
	check(err)
	if child.ParentMessageID == nil || *child.ParentMessageID != 1 {
		t.Fatal("reparent mismatch")
	}
	// 第二个用户模拟大量会话。每个会话一条消息，内容及用户均与外部数据隔离。
	last = 0
	for _, n := range []int{10, 100, 500, 1000, 3000} {
		var convs []models.Conversation
		for i := last; i < n; i++ {
			key := fmt.Sprintf("many%d", i)
			convs = append(convs, models.Conversation{UserID: 2, SessionKey: key, PublicID: key, Status: "active"})
		}
		check(db.CreateInBatches(convs, 100).Error)
		rows := make([]models.Message, len(convs))
		for i, c := range convs {
			rows[i] = models.Message{ConversationID: c.ID, UserID: 2, PublicID: c.PublicID, Role: "user", Content: body}
		}
		check(db.CreateInBatches(rows, 100).Error)
		last = n
		run(n, "many-missing", func(r *Repo) error { _, err := r.ListConversationsForSearch(ctx, 2, 0, 21, "absent"); return err })
	}
	check(db.Model(&models.Message{}).Where("user_id = ?", 2).UpdateColumn("content", strings.Repeat("b", 16384)).Error)
	run(3000, "many-16K-missing", func(r *Repo) error { _, err := r.ListConversationsForSearch(ctx, 2, 0, 21, "absent"); return err })
}
