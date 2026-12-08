package feed

import (
	"context"
	"errors"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"golang.org/x/sync/singleflight"
)

type Loader func(context.Context) (Feed, error)

var errLoader = errors.New("feed: loader failed unexpectedly")

type HandlerOptions struct {
	Load       Loader
	CacheTTL   *time.Duration
	Extensions map[string]Format
	Extension  func(*http.Request) string
	OnError    func(error)
	Clock      func() time.Time
}

type cacheEntry struct {
	body        []byte
	etag        string
	generatedAt time.Time
}

type handler struct {
	options HandlerOptions
	ttl     time.Duration
	cacheMu sync.RWMutex
	cache   map[Format]cacheEntry
	loads   singleflight.Group
}

func NewHandler(options HandlerOptions) (http.Handler, error) {
	if options.Load == nil {
		return nil, errors.New("feed: a loader is required")
	}
	ttl := time.Minute
	if options.CacheTTL != nil {
		ttl = max(0, *options.CacheTTL)
	}
	extensions := map[string]Format{"rss": RSS2, "atom": Atom1, "json": JSONFeed}
	for extension, format := range options.Extensions {
		if extension == "" || format.ContentType() == "" {
			return nil, ErrInput
		}
		extensions[strings.ToLower(extension)] = format
	}
	options.Extensions = extensions
	if options.Clock == nil {
		options.Clock = time.Now
	}
	if options.Extension == nil {
		options.Extension = func(r *http.Request) string { return strings.TrimPrefix(path.Ext(r.URL.Path), ".") }
	}
	return &handler{options: options, ttl: ttl, cache: make(map[Format]cacheEntry)}, nil
}

func (h *handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	format, found := h.options.Extensions[strings.ToLower(h.options.Extension(r))]
	if !found {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	entry, err := h.entry(r.Context(), format)
	if err != nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("ETag", entry.etag)
	if r.Header.Get("If-None-Match") == entry.etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Type", format.ContentType())
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Length", strconv.Itoa(len(entry.body)))
	cacheControl := "no-store"
	if h.ttl > 0 {
		cacheControl = "public, max-age=" + strconv.FormatInt(int64(h.ttl/time.Second), 10)
	}
	w.Header().Set("Cache-Control", cacheControl)
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = w.Write(entry.body)
	}
}

func (h *handler) entry(ctx context.Context, format Format) (cacheEntry, error) {
	if h.ttl == 0 {
		return h.load(ctx, format)
	}
	if entry, found := h.cached(format); found {
		return entry, nil
	}
	select {
	case <-ctx.Done():
		return cacheEntry{}, ctx.Err()
	case result := <-h.loads.DoChan(string(format), func() (any, error) {
		if entry, found := h.cached(format); found {
			return entry, nil
		}
		entry, err := h.load(ctx, format)
		if err == nil {
			h.cacheMu.Lock()
			h.cache[format] = entry
			h.cacheMu.Unlock()
		}
		return entry, err
	}):
		return result.Val.(cacheEntry), result.Err
	}
}

func (h *handler) cached(format Format) (cacheEntry, bool) {
	h.cacheMu.RLock()
	entry, ok := h.cache[format]
	h.cacheMu.RUnlock()
	return entry, ok && h.options.Clock().Sub(entry.generatedAt) <= h.ttl
}

func (h *handler) load(ctx context.Context, format Format) (entry cacheEntry, err error) {
	value, err := loadSafely(func() (Feed, error) { return h.options.Load(ctx) })
	if err == nil {
		entry.body, err = Serialize(value, format, Options{Clock: h.options.Clock})
	}
	if err != nil {
		reportError(h.options.OnError, err)
		return cacheEntry{}, err
	}
	entry.generatedAt = h.options.Clock()
	entry.etag = etag(string(entry.body))
	return entry, nil
}

func loadSafely[T any](load func() (T, error)) (value T, err error) {
	defer func() {
		if recover() != nil {
			err = errLoader
		}
	}()
	return load()
}

func reportError(report func(error), err error) {
	if report != nil {
		defer func() { _ = recover() }()
		report(err)
	}
}

func etag(body string) string {
	hash := uint32(5381)
	for _, code := range utf16.Encode([]rune(body)) {
		hash = (hash * 33) ^ uint32(code)
	}
	return `"` + strconv.FormatUint(uint64(hash), 36) + `"`
}
