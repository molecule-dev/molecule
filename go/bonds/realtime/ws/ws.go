// Package ws provides the Molecule JSON room protocol over WebSocket.
package ws

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/coder/websocket"

	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/internal/realtimehub"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

type Config struct {
	Path                                               string
	AllowedOrigins                                     []string
	MaxClients, MaxRooms, MaxRoomsPerClient, QueueSize int
	// AllowUnrestrictedJoins permits client room joins without an authorization guard.
	AllowUnrestrictedJoins bool
	Authenticate           func(*http.Request) (string, bool)
}

type Provider struct {
	*realtimehub.Hub
	cfg        Config
	origins    httpmiddleware.OriginPolicy
	attachment realtimehub.HTTPAttachment
}

var _ realtime.Provider = (*Provider)(nil)
var _ realtime.HTTPAttacher = (*Provider)(nil)
var _ http.Handler = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	if cfg.Path == "" {
		cfg.Path = "/ws"
	}
	if !strings.HasPrefix(cfg.Path, "/") || strings.HasPrefix(cfg.Path, "//") || strings.ContainsAny(cfg.Path, "?\\#\r\n") {
		return nil, realtime.ErrInvalid
	}
	origins, err := httpmiddleware.NewOriginPolicy(cfg.AllowedOrigins)
	if err != nil {
		return nil, err
	}
	cfg.AllowedOrigins = slices.Clone(cfg.AllowedOrigins)
	hub, err := realtimehub.New(realtimehub.Config{MaxClients: cfg.MaxClients, MaxRooms: cfg.MaxRooms, MaxRoomsPerClient: cfg.MaxRoomsPerClient,
		QueueSize: cfg.QueueSize, AllowUnrestrictedJoins: cfg.AllowUnrestrictedJoins, RequireBroadcastRoom: true})
	if err != nil {
		return nil, err
	}
	return &Provider{Hub: hub, cfg: cfg, origins: origins}, nil
}

func (p *Provider) AttachHTTPServer(ctx context.Context, server *http.Server) error {
	return p.attachment.Bind(ctx, server, p.cfg.Path, false, p)
}

// Serve runs the WebSocket transport on an explicitly supplied standalone listener.
func (p *Provider) Serve(ctx context.Context, listener net.Listener) error {
	return p.attachment.Serve(ctx, listener, p.cfg.Path, false, p)
}

func (p *Provider) Close() error {
	p.attachment.Close()
	return p.Hub.Close()
}

func (p *Provider) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != p.cfg.Path {
		http.NotFound(w, r)
		return
	}
	origins := r.Header.Values("Origin")
	if len(origins) > 1 || len(origins) == 1 && origins[0] != "" && !p.origins.Allows(r, origins[0]) {
		http.Error(w, "Origin is not allowed", http.StatusForbidden)
		return
	}
	if len(r.URL.RawQuery) > 16<<10 {
		http.Error(w, "Upgrade request is too large", http.StatusBadRequest)
		return
	}
	var user string
	if p.cfg.Authenticate != nil {
		var authenticated bool
		user, authenticated = p.cfg.Authenticate(r)
		if !authenticated || user == "" {
			http.Error(w, "Authentication required", http.StatusUnauthorized)
			return
		}
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{OriginPatterns: p.cfg.AllowedOrigins})
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(realtime.MaxFrameBytes)

	auth := make(map[string]string)
	for key, list := range r.URL.Query() {
		if len(list) > 0 {
			auth[key] = list[len(list)-1]
		}
	}
	id, frames, err := p.Connect(user, auth, r.Header)
	if err != nil {
		_ = conn.Close(websocket.StatusTryAgainLater, "Connection capacity unavailable")
		return
	}
	defer p.Disconnect(id, "connection closed")
	// The HTTP request context can be cancelled by the upgraded connection's
	// hijacker. The socket and provider close paths govern this connection.
	ctx, cancel := context.WithCancel(context.WithoutCancel(r.Context()))
	defer cancel()
	go writeFrames(ctx, cancel, conn, frames)
	for {
		_, payload, err := conn.Read(ctx)
		if err != nil {
			return
		}
		if frame, valid := decodeClientFrame(payload); valid {
			_, _ = p.Dispatch(ctx, id, frame)
		}
	}
}

func decodeClientFrame(payload []byte) (realtime.Frame, bool) {
	var fields map[string]json.RawMessage
	if json.Unmarshal(payload, &fields) != nil || fields == nil {
		return realtime.Frame{}, false
	}
	frame := realtime.Frame{Data: fields["data"]}
	if event, present := fields["event"]; present && (json.Unmarshal(event, &frame.Event) != nil || frame.Event == "") {
		return realtime.Frame{}, false
	}
	if room, present := fields["room"]; present && json.Unmarshal(room, &frame.Room) != nil {
		return realtime.Frame{}, false
	}
	return frame, true
}

func writeFrames(ctx context.Context, cancel context.CancelFunc, conn *websocket.Conn, frames <-chan realtime.Frame) {
	defer cancel()
	for {
		select {
		case <-ctx.Done():
			return
		case frame, open := <-frames:
			if !open {
				return
			}
			payload, err := json.Marshal(frame)
			if err != nil {
				return
			}
			write, done := context.WithTimeout(ctx, 10*time.Second)
			err = conn.Write(write, websocket.MessageText, payload)
			done()
			if err != nil {
				return
			}
		}
	}
}
