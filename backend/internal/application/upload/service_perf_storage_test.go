//go:build perfstorage

package upload

import (
	"context"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/DEEIX-AI/DEEIX-Chat/backend/internal/infra/objectstorage"
)

type auditStorageProvider struct{ store objectstorage.Store }

func (p auditStorageProvider) Open(context.Context) (objectstorage.Store, error) { return p.store, nil }

type auditObjectStore struct {
	objectstorage.Store
	read, written        int64
	puts, opens, deletes int
}

type auditObjectReader struct {
	io.ReadCloser
	total *int64
}

func (r auditObjectReader) Read(p []byte) (int, error) {
	n, err := r.ReadCloser.Read(p)
	*r.total += int64(n)
	return n, err
}

func (s *auditObjectStore) Put(ctx context.Context, key string, body io.Reader, opts objectstorage.PutOptions) (objectstorage.ObjectInfo, error) {
	info, err := s.Store.Put(ctx, key, body, opts)
	s.puts++
	s.written += info.SizeBytes
	return info, err
}

func (s *auditObjectStore) Open(ctx context.Context, key string) (io.ReadCloser, objectstorage.ObjectInfo, error) {
	reader, info, err := s.Store.Open(ctx, key)
	if err != nil {
		return nil, info, err
	}
	s.opens++
	return auditObjectReader{reader, &s.read}, info, nil
}

func (s *auditObjectStore) Delete(ctx context.Context, key string) error {
	s.deletes++
	return s.Store.Delete(ctx, key)
}

func TestAuditDuplicateUpload(t *testing.T) {
	for _, size := range []int{1024, 1024 * 1024, 8 * 1024 * 1024} {
		service := newUploadTestService(newUploadTestRepo(), newUploadTestStore())
		local := objectstorage.NewLocal(t.TempDir())
		data := strings.Repeat("x", size)
		var firstID string
		for _, repeat := range []bool{false, true} {
			store := &auditObjectStore{Store: local}
			service.SetObjectStoreProvider(auditStorageProvider{store})
			input := uploadTestInput("audit.txt", data)
			input.MaxBytes = 8 * 1024 * 1024
			start := time.Now()
			result, err := service.UploadFile(t.Context(), input)
			elapsed := time.Since(start)
			if err != nil {
				t.Fatal(err)
			}
			if result.Reused != repeat || (repeat && firstID != result.File.FileID) {
				t.Fatal("unexpected upload result")
			}
			if repeat && (store.puts != 0 || store.deletes != 0 || store.read != int64(size)) {
				t.Fatal("expected full integrity read without a transient write or delete")
			}
			firstID = result.File.FileID
			t.Logf("size=%d reused=%t puts=%d opens=%d deletes=%d written=%d read=%d us=%d", size, repeat, store.puts, store.opens, store.deletes, store.written, store.read, elapsed.Microseconds())
		}
	}
}
