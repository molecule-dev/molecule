package kandinsky

import (
	"bytes"
	"context"
	"crypto/sha256"
	"net/http"
	"sync"
)

const (
	cachedVideos     = 8
	cachedVideoBytes = 128 << 20
)

type download struct {
	done chan struct{}
	data []byte
	err  error
}

type contentCache struct {
	mu       sync.Mutex
	flights  map[[32]byte]*download
	content  map[[32]byte][]byte
	order    [][32]byte
	retained int
}

func (c *contentCache) download(ctx context.Context, cfg connection, path string) ([]byte, error) {
	// Cache results only within the origin and credential scope that read them.
	key := sha256.Sum256([]byte(cfg.BaseURL + "\x00" + cfg.APIKey + "\x00" + path))
	c.mu.Lock()
	if data, ok := c.content[key]; ok {
		c.mu.Unlock()
		return bytes.Clone(data), nil
	}
	if existing, ok := c.flights[key]; ok {
		c.mu.Unlock()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-existing.done:
			return bytes.Clone(existing.data), existing.err
		}
	}
	if c.flights == nil {
		c.flights = make(map[[32]byte]*download)
		c.content = make(map[[32]byte][]byte)
	}
	active := &download{done: make(chan struct{})}
	c.flights[key] = active
	c.mu.Unlock()

	data, err := remote(ctx, cfg, path, http.MethodGet, nil, "", true)
	data = bytes.Clone(data)
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.flights, key)
	if err == nil {
		for len(c.order) > 0 && (len(c.order) >= cachedVideos || c.retained+len(data) > cachedVideoBytes) {
			oldest := c.order[0]
			c.order = c.order[1:]
			c.retained -= len(c.content[oldest])
			delete(c.content, oldest)
		}
		c.content[key] = data
		c.order = append(c.order, key)
		c.retained += len(data)
	}
	active.data, active.err = data, err
	close(active.done)
	return bytes.Clone(data), err
}
