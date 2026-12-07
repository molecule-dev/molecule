package app

import (
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

type rateBucket struct {
	end   time.Time
	count int
}

type accountLimiter struct {
	mu      sync.Mutex
	buckets map[string]rateBucket
	sweepAt time.Time
	now     func() time.Time
}

func (l *accountLimiter) wrap(scope string, limit int, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		peer, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil {
			peer = r.RemoteAddr
		}
		if !l.take(scope+":"+peer, limit) {
			w.Header().Set("Retry-After", "60")
			httpmiddleware.WriteError(w, http.StatusTooManyRequests, "resource.error.rateLimited", "Too many requests.")
			return
		}
		next(w, r)
	}
}

func (l *accountLimiter) take(key string, limit int) bool {
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()
	if !now.Before(l.sweepAt) {
		for entry, bucket := range l.buckets {
			if !now.Before(bucket.end) {
				delete(l.buckets, entry)
			}
		}
		l.sweepAt = now.Add(time.Minute)
	}
	bucket, ok := l.buckets[key]
	if !ok && len(l.buckets) >= 4096 {
		return false
	}
	if !now.Before(bucket.end) {
		bucket = rateBucket{end: now.Add(time.Minute)}
	}
	if bucket.count >= limit {
		return false
	}
	bucket.count++
	l.buckets[key] = bucket
	return true
}
