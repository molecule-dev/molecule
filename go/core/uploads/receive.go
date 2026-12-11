package uploads

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"sync"
	"time"
)

type batchKey struct{}

// RequestBatch owns uploaded objects until the handler accepts their ownership.
type RequestBatch struct {
	provider Provider
	cleanup  sync.Mutex
	mu       sync.Mutex
	files    []File
}

// TrackRequest ties cleanup to the provider that actually received the files.
func TrackRequest(r *http.Request, provider Provider) (*http.Request, *RequestBatch) {
	batch := &RequestBatch{provider: provider}
	return r.WithContext(context.WithValue(r.Context(), batchKey{}, batch)), batch
}

func (b *RequestBatch) Add(file File) {
	if file.ID != "" {
		b.mu.Lock()
		b.files = append(b.files, file)
		b.mu.Unlock()
	}
}

func requestBatch(r *http.Request) *RequestBatch {
	if r == nil {
		return nil
	}
	batch, _ := r.Context().Value(batchKey{}).(*RequestBatch)
	return batch
}

// GetUploads returns the request's owned files in arrival order.
func GetUploads(r *http.Request, field string) []File {
	result := []File{}
	if b := requestBatch(r); b != nil {
		b.mu.Lock()
		defer b.mu.Unlock()
		for _, file := range b.files {
			if field == "" || file.Field == field {
				result = append(result, file)
			}
		}
	}
	return result
}

// DetachUpload gives ownership of the stored object to the route handler.
func DetachUpload(r *http.Request, id string) {
	if b := requestBatch(r); b != nil {
		b.cleanup.Lock()
		defer b.cleanup.Unlock()
		b.mu.Lock()
		defer b.mu.Unlock()
		b.files = slices.DeleteFunc(b.files, func(file File) bool { return file.ID == id })
	}
}

// DiscardUploads deletes pending uploads, retaining failures for a later retry.
func DiscardUploads(r *http.Request) error {
	if b := requestBatch(r); b != nil {
		return b.Discard(r.Context())
	}
	return nil
}

func (b *RequestBatch) Discard(ctx context.Context) error {
	b.cleanup.Lock()
	defer b.cleanup.Unlock()
	b.mu.Lock()
	files := b.files
	b.files = nil
	b.mu.Unlock()
	if len(files) == 0 {
		return nil
	}
	if b.provider == nil {
		b.mu.Lock()
		b.files = append(files, b.files...)
		b.mu.Unlock()
		return ErrProvider
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	var failures []File
	var errs []error
	for _, file := range files {
		if err := b.provider.Delete(ctx, file.ID); err != nil && !errors.Is(err, ErrMissing) {
			failures = append(failures, file)
			errs = append(errs, err)
		}
	}
	b.mu.Lock()
	b.files = append(failures, b.files...)
	b.mu.Unlock()
	return errors.Join(errs...)
}
