// Package sse provides the Molecule SSE room protocol on an existing HTTP server.
package sse

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"golang.org/x/net/http/httpguts"

	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/internal/realtimehub"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

type Config struct {
	Path                                               string
	AllowedOrigins                                     []string
	KeepAlive                                          time.Duration
	MaxClients, MaxRooms, MaxRoomsPerClient, QueueSize int
	AllowUnrestrictedJoins                             bool
	// Headers adds response headers to streams without changing their framing or CORS policy.
	Headers http.Header
	// Authenticate binds stream operations to an application-verified account.
	// Follow-up POSTs also match credentials used to establish the stream.
	Authenticate func(*http.Request) (string, bool)
}

type Provider struct {
	*realtimehub.Hub
	cfg        Config
	origins    httpmiddleware.OriginPolicy
	attachment realtimehub.HTTPAttachment
	lifetime   context.Context
	stop       context.CancelFunc
}

var _ realtime.Provider = (*Provider)(nil)
var _ realtime.HTTPAttacher = (*Provider)(nil)
var _ http.Handler = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	if cfg.Path == "" {
		cfg.Path = "/sse"
	}
	if !strings.HasPrefix(cfg.Path, "/") || strings.HasPrefix(cfg.Path, "//") || strings.ContainsAny(cfg.Path, "?\\#\r\n") || cfg.KeepAlive < 0 {
		return nil, realtime.ErrInvalid
	}
	if cfg.KeepAlive == 0 {
		cfg.KeepAlive = 30 * time.Second
	}
	headers, err := streamHeaders(cfg.Headers)
	if err != nil {
		return nil, err
	}
	cfg.Headers = headers
	origins, err := httpmiddleware.NewOriginPolicy(cfg.AllowedOrigins)
	if err != nil {
		return nil, err
	}
	hub, err := realtimehub.New(realtimehub.Config{MaxClients: cfg.MaxClients, MaxRooms: cfg.MaxRooms, MaxRoomsPerClient: cfg.MaxRoomsPerClient,
		QueueSize: cfg.QueueSize, AllowUnrestrictedJoins: cfg.AllowUnrestrictedJoins, RequireBroadcastRoom: true})
	if err != nil {
		return nil, err
	}
	lifetime, stop := context.WithCancel(context.Background())
	return &Provider{Hub: hub, cfg: cfg, origins: origins, lifetime: lifetime, stop: stop}, nil
}

func streamHeaders(input http.Header) (http.Header, error) {
	headers := make(http.Header, len(input))
	for key, values := range input {
		if !httpguts.ValidHeaderFieldName(key) {
			return nil, realtime.ErrInvalid
		}
		name := http.CanonicalHeaderKey(key)
		switch name {
		case "Cache-Control", "Connection", "Content-Encoding", "Content-Length", "Content-Type", "Keep-Alive",
			"Set-Cookie", "Trailer", "Transfer-Encoding", "Upgrade", "Vary", "X-Accel-Buffering":
			return nil, realtime.ErrInvalid
		}
		if strings.HasPrefix(name, "Access-Control-") {
			return nil, realtime.ErrInvalid
		}
		for _, value := range values {
			if !httpguts.ValidHeaderFieldValue(value) {
				return nil, realtime.ErrInvalid
			}
			headers.Add(name, value)
		}
	}
	return headers, nil
}

func (p *Provider) AttachHTTPServer(ctx context.Context, server *http.Server) error {
	return p.attachment.Bind(ctx, server, p.cfg.Path, false, p)
}

// Serve runs the SSE transport on an explicitly supplied standalone listener.
// It owns the listener once attached and returns when ctx ends or Close is called.
func (p *Provider) Serve(ctx context.Context, listener net.Listener) error {
	if listener == nil {
		return realtime.ErrInvalid
	}
	server := &http.Server{Handler: http.NewServeMux(), ReadHeaderTimeout: 5 * time.Second}
	if err := p.AttachHTTPServer(ctx, server); err != nil {
		return err
	}
	defer p.Close()
	shutdown := func() { _ = server.Close() }
	stopContext := context.AfterFunc(ctx, shutdown)
	defer stopContext()
	stopProvider := context.AfterFunc(p.lifetime, shutdown)
	defer stopProvider()
	err := server.Serve(listener)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func (p *Provider) Close() error {
	p.attachment.Close()
	p.stop()
	return p.Hub.Close()
}

func (p *Provider) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != p.cfg.Path {
		http.NotFound(w, r)
		return
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		w.Header().Add("Vary", "Origin")
		if !p.origins.Allows(r, origin) {
			respond(w, 403, "Origin is not allowed")
			return
		}
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Access-Control-Allow-Credentials", "true")
	}
	if r.Method == http.MethodOptions {
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	var user string
	if p.cfg.Authenticate != nil {
		var authenticated bool
		user, authenticated = p.cfg.Authenticate(r)
		if !authenticated || user == "" {
			respond(w, 401, "Authentication required")
			return
		}
	}
	switch r.Method {
	case http.MethodGet:
		p.subscribe(w, r, user)
	case http.MethodPost:
		p.post(w, r, user)
	default:
		w.Header().Set("Allow", "GET, POST, OPTIONS")
		respond(w, 405, "Method not allowed")
	}
}

func (p *Provider) subscribe(w http.ResponseWriter, r *http.Request, user string) {
	if len(r.URL.RawQuery) > 16<<10 {
		respond(w, 400, "Stream request is too large")
		return
	}
	controller := http.NewResponseController(w)
	auth := make(map[string]string)
	for key, values := range r.URL.Query() {
		if key != "room" && key != "rooms" && len(values) > 0 {
			auth[key] = values[len(values)-1]
		}
	}
	if header := r.Header.Get("Authorization"); header != "" {
		auth["authorization"] = header
	}
	id, frames, err := p.Connect(user, auth, r.Header)
	if err != nil {
		respond(w, 503, "Stream capacity is unavailable")
		return
	}
	defer p.Disconnect(id, "connection closed")
	for name, values := range p.cfg.Headers {
		for _, value := range values {
			w.Header().Add(name, value)
		}
	}
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	connected, _ := json.Marshal(map[string]string{"clientId": id})
	if err := writeFrame(w, controller, realtime.Frame{Event: "connected", Data: connected}); err != nil {
		return
	}
	for _, room := range requestedRooms(r.URL.RawQuery) {
		if err := p.ProtocolJoin(r.Context(), id, room); err != nil {
			break
		}
	}
	ticker := time.NewTicker(p.cfg.KeepAlive)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case frame, open := <-frames:
			if !open || writeFrame(w, controller, frame) != nil {
				return
			}
		case <-ticker.C:
			_ = controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if _, err := io.WriteString(w, ": keepalive\n\n"); err != nil || controller.Flush() != nil {
				return
			}
		}
	}
}

func (p *Provider) post(w http.ResponseWriter, r *http.Request, user string) {
	if r.ContentLength > realtime.MaxFrameBytes {
		respond(w, http.StatusRequestEntityTooLarge, "Message is too large")
		return
	}
	var raw json.RawMessage
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, realtime.MaxFrameBytes))
	err := decoder.Decode(&raw)
	if err == nil {
		if err = decoder.Decode(new(any)); err == io.EOF {
			err = nil
		} else if err == nil {
			err = realtime.ErrInvalid
		}
	}
	var overLimit *http.MaxBytesError
	if errors.As(err, &overLimit) {
		respond(w, http.StatusRequestEntityTooLarge, "Message is too large")
		return
	}
	if err != nil {
		respond(w, 400, "Invalid JSON")
		return
	}
	var fields map[string]json.RawMessage
	var clientID string
	if json.Unmarshal(raw, &fields) != nil || json.Unmarshal(fields["clientId"], &clientID) != nil || clientID == "" {
		respond(w, 400, "Missing clientId")
		return
	}
	token := r.URL.Query().Get("token")
	if token == "" {
		token = strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	}
	if !p.MatchesHandshake(clientID, user, r.Header, token) {
		respond(w, 404, "Unknown clientId")
		return
	}
	frame, room, issue := decodeEvent(fields)
	if issue != "" {
		respond(w, 400, issue)
		return
	}
	accepted, err := p.Dispatch(r.Context(), clientID, frame)
	switch {
	case errors.Is(err, realtime.ErrDenied):
		respond(w, 403, `Not joined to room "`+room+`"`)
	case errors.Is(err, realtime.ErrUnknownClient):
		respond(w, 404, "Unknown clientId")
	case errors.Is(err, realtime.ErrInvalid):
		respond(w, 400, "Invalid event payload")
	case err != nil:
		respond(w, 503, "Stream is unavailable")
	case accepted:
		respond(w, 202, "")
	default:
		respond(w, 200, "")
	}
}

// decodeEvent recognizes the SSE wire envelope and the public error shape for
// each reserved event. The hub still enforces transport-independent rules.
func decodeEvent(fields map[string]json.RawMessage) (frame realtime.Frame, room, issue string) {
	frame = realtime.Frame{Event: "message", Data: fields["data"]}
	if raw, present := fields["event"]; present {
		frame.Event = ""
		if json.Unmarshal(raw, &frame.Event) != nil || !realtimehub.ValidName(frame.Event) {
			return frame, "", "Invalid event"
		}
	}
	if !strings.HasPrefix(frame.Event, "molecule:") {
		if raw, present := fields["room"]; present && json.Unmarshal(raw, &frame.Room) != nil {
			return frame, "", "Invalid event payload"
		}
		return frame, "", ""
	}
	var label string
	switch frame.Event {
	case realtime.JoinEvent:
		label = "join"
	case realtime.LeaveEvent:
		label = "leave"
	case realtime.RoomSendEvent:
		label = "room-send"
	default:
		return frame, "", `Unknown reserved event "` + frame.Event + `"`
	}
	var payload map[string]json.RawMessage
	if json.Unmarshal(frame.Data, &payload) != nil || json.Unmarshal(payload["room"], &room) != nil || !realtimehub.ValidName(room) {
		return frame, "", "Invalid " + label + " payload"
	}
	wire := map[string]json.RawMessage{"room": payload["room"]}
	if frame.Event == realtime.RoomSendEvent {
		var nested string
		if json.Unmarshal(payload["event"], &nested) != nil || !realtimehub.ValidName(nested) || strings.HasPrefix(nested, "molecule:") {
			return frame, "", "Invalid room-send payload"
		}
		wire["event"] = payload["event"]
		if data, present := payload["data"]; present {
			wire["data"] = data
		}
	}
	frame.Data, _ = json.Marshal(wire)
	return frame, room, ""
}

func requestedRooms(query string) []string {
	rooms := make([]string, 0, 8)
	seen := make(map[string]bool)
	for field := range strings.SplitSeq(query, "&") {
		key, value, found := strings.Cut(field, "=")
		if !found || key != "room" && key != "rooms" {
			continue
		}
		value, err := url.QueryUnescape(value)
		if err != nil {
			continue
		}
		for part := range strings.SplitSeq(value, ",") {
			part = strings.TrimSpace(part)
			if realtimehub.ValidName(part) && !seen[part] {
				rooms = append(rooms, part)
				seen[part] = true
				if len(rooms) == 64 {
					return rooms
				}
			}
		}
	}
	return rooms
}

func writeFrame(w http.ResponseWriter, controller *http.ResponseController, frame realtime.Frame) error {
	_ = controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if _, err := io.WriteString(w, "event: "+frame.Event+"\ndata: "+string(frame.Data)+"\n\n"); err != nil {
		return err
	}
	return controller.Flush()
}

func respond(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Cache-Control", "no-store")
	if message != "" {
		httpmiddleware.WriteJSON(w, status, map[string]string{"error": message})
		return
	}
	httpmiddleware.WriteJSON(w, status, map[string]bool{"ok": true})
}
