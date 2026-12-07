package llm

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/molecule-dev/molecule/go/core/aisummary"
)

const cacheLimit = 16 << 20

type CachedSummary struct {
	Summary   string `json:"summary"`
	WithinCap *bool  `json:"withinCap,omitempty"`
}

type Cache interface {
	Get(string) (CachedSummary, bool)
	Set(string, CachedSummary)
}

type FileCache struct {
	path string
	mu   sync.Mutex
	data map[string]CachedSummary
}

type cacheFile struct {
	Version int                      `json:"version"`
	Entries map[string]CachedSummary `json:"entries"`
}

func SummaryKey(input aisummary.Input) string {
	var basis bytes.Buffer
	encoder := json.NewEncoder(&basis)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode([]any{strings.Join(strings.Fields(input.Text), " "), nonzero(input.MaxWords), nonzero(input.Sentences),
		nonzero(input.MaxLength), nonempty(string(input.Format)), nonempty(input.Focus), nonempty(input.Model)})
	digest := sha256.Sum256(bytes.TrimSuffix(basis.Bytes(), []byte{'\n'}))
	return hex.EncodeToString(digest[:])
}

func nonzero(value int) any {
	if value == 0 {
		return nil
	}
	return value
}

func nonempty(value string) any {
	if value == "" {
		return nil
	}
	return value
}

func OpenFileCache(filename string) (*FileCache, error) {
	if filename == "" {
		return nil, errors.New("summary cache: a file path is required")
	}
	cache := &FileCache{path: filename, data: make(map[string]CachedSummary)}
	file, err := os.Open(filename)
	if errors.Is(err, os.ErrNotExist) {
		return cache, nil
	}
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, cacheLimit+1))
	if err != nil {
		return nil, err
	}
	var existing cacheFile
	if len(data) <= cacheLimit && json.Unmarshal(data, &existing) == nil && (existing.Version == 1 || existing.Version == 0) {
		maps.Copy(cache.data, existing.Entries)
	}
	return cache, nil
}

func (cache *FileCache) Get(key string) (CachedSummary, bool) {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	value, ok := cache.data[key]
	return cloneCached(value), ok
}

func (cache *FileCache) Set(key string, value CachedSummary) {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	cache.data[key] = cloneCached(value)
}

func (cache *FileCache) Entries() map[string]CachedSummary {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	result := make(map[string]CachedSummary, len(cache.data))
	for key, value := range cache.data {
		result[key] = cloneCached(value)
	}
	return result
}

func cloneCached(value CachedSummary) CachedSummary {
	if value.WithinCap != nil {
		within := *value.WithinCap
		value.WithinCap = &within
	}
	return value
}

func (cache *FileCache) Save() error {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	folder := filepath.Dir(cache.path)
	if err := os.MkdirAll(folder, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cacheFile{1, cache.data}, "", "  ")
	if err != nil {
		return err
	}
	if len(data)+1 > cacheLimit {
		return errors.New("summary cache: file exceeds its limit")
	}
	temp, err := os.CreateTemp(folder, ".summary-*")
	if err != nil {
		return err
	}
	defer os.Remove(temp.Name())
	_, writeErr := temp.Write(append(data, '\n'))
	if err := errors.Join(writeErr, temp.Close()); err != nil {
		return err
	}
	return os.Rename(temp.Name(), cache.path)
}

type CachedResult struct {
	aisummary.Result
	Cached bool   `json:"cached"`
	Key    string `json:"key"`
}

func SummarizeCached(ctx context.Context, input aisummary.Input, cache Cache, provider aisummary.Provider) (CachedResult, error) {
	if cache == nil || provider == nil {
		return CachedResult{}, errors.New("summary cache: a cache and a summarizer are required")
	}
	key := SummaryKey(input)
	if value, found := cache.Get(key); found && value.Summary != "" && (value.WithinCap == nil || *value.WithinCap) {
		return CachedResult{Result: aisummary.Result{Summary: value.Summary, WithinCap: value.WithinCap}, Cached: true, Key: key}, nil
	}
	result, err := provider.Summarize(ctx, input)
	if err != nil {
		return CachedResult{}, err
	}
	if result.Summary != "" && (result.WithinCap == nil || *result.WithinCap) {
		cache.Set(key, CachedSummary{Summary: result.Summary, WithinCap: result.WithinCap})
	}
	return CachedResult{Result: result, Key: key}, nil
}
