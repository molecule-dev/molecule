package socketio

import (
	"bufio"
	"context"
	"net"
	"net/http"
	"sync"
)

type admissionKey struct{}

// A new Engine.IO WebSocket can send its OPEN packet before Socket.IO has
// subscribed to its incoming data. Hold client reads until the synchronous
// Engine.IO upgrade handler has finished installing those listeners.
func (p *Provider) serveUpgrade(w http.ResponseWriter, r *http.Request) {
	gate := &admission{transportReady: make(chan struct{})}
	defer close(gate.transportReady)
	p.handler.ServeHTTP(upgradeWriter{ResponseWriter: w, gate: gate}, r.WithContext(context.WithValue(r.Context(), admissionKey{}, gate)))
}

type admission struct {
	transportReady chan struct{}
	mu             sync.Mutex
	namespaceReady chan struct{}
}

func (g *admission) beginNamespace() func() {
	if g == nil {
		return func() {}
	}
	g.mu.Lock()
	ready := make(chan struct{})
	g.namespaceReady = ready
	g.mu.Unlock()
	var once sync.Once
	return func() { once.Do(func() { close(ready) }) }
}

func (g *admission) waitNamespace(closed <-chan struct{}) bool {
	g.mu.Lock()
	current := g.namespaceReady
	g.mu.Unlock()
	if current == nil {
		return true
	}
	select {
	case <-current:
		return true
	case <-closed:
		return false
	}
}

type upgradeWriter struct {
	http.ResponseWriter
	gate *admission
}

func (w upgradeWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w upgradeWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, buffers, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err != nil {
		return nil, nil, err
	}
	return &upgradeConn{Conn: conn, gate: w.gate, closed: make(chan struct{})}, buffers, nil
}

type upgradeConn struct {
	net.Conn
	gate   *admission
	closed chan struct{}
	once   sync.Once
}

func (c *upgradeConn) Read(buffer []byte) (int, error) {
	select {
	case <-c.closed:
		return 0, net.ErrClosed
	case <-c.gate.transportReady:
	}
	n, err := c.Conn.Read(buffer)
	if n > 0 {
		// The namespace acknowledgement can also reach the peer just before
		// the Socket.IO client map records the admitted namespace.
		if !c.gate.waitNamespace(c.closed) {
			return 0, net.ErrClosed
		}
	}
	return n, err
}

func (c *upgradeConn) Close() error {
	c.once.Do(func() { close(c.closed) })
	return c.Conn.Close()
}
