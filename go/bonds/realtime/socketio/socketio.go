// Package socketio provides Molecule rooms over Socket.IO and Engine.IO v4.
package socketio

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"strings"
	"sync"

	engineio "github.com/zishang520/engine.io/v2/engine"
	"github.com/zishang520/socket.io-go-parser/v2/parser"
	"github.com/zishang520/socket.io/v2/socket"

	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/internal/realtimehub"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

type Config struct {
	Path                                               string
	Namespace                                          string
	AllowedOrigins                                     []string
	MaxClients, MaxRooms, MaxRoomsPerClient, QueueSize int
	// AllowUnrestrictedJoins permits client room joins without an authorization guard.
	AllowUnrestrictedJoins bool
	Authenticate           func(*http.Request) (string, bool)
}

type Provider struct {
	*realtimehub.Hub
	cfg        Config
	engine     *socket.Server
	handler    http.Handler
	origins    httpmiddleware.OriginPolicy
	attachment realtimehub.HTTPAttachment
	close      sync.Once
}

type session struct {
	ctx    context.Context
	cancel context.CancelFunc
	frames <-chan realtime.Frame
	ready  func()
}

type accountKey struct{}

func verifiedAccount(r *http.Request) string {
	user, _ := r.Context().Value(accountKey{}).(string)
	return user
}

var _ realtime.Provider = (*Provider)(nil)
var _ realtime.HTTPAttacher = (*Provider)(nil)
var _ http.Handler = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	if cfg.Path == "" {
		cfg.Path = "/socket.io"
	}
	if cfg.Namespace == "" {
		cfg.Namespace = "/"
	}
	cfg.Path = strings.TrimSuffix(cfg.Path, "/")
	if !validPath(cfg.Path) || !validPath(cfg.Namespace) {
		return nil, realtime.ErrInvalid
	}
	origins, err := httpmiddleware.NewOriginPolicy(cfg.AllowedOrigins)
	if err != nil {
		return nil, err
	}
	hub, err := realtimehub.New(realtimehub.Config{MaxClients: cfg.MaxClients, MaxRooms: cfg.MaxRooms, MaxRoomsPerClient: cfg.MaxRoomsPerClient,
		QueueSize: cfg.QueueSize, AllowUnrestrictedJoins: cfg.AllowUnrestrictedJoins})
	if err != nil {
		return nil, err
	}
	options := socket.DefaultServerOptions()
	options.SetPath(cfg.Path)
	options.SetMaxHttpBufferSize(realtime.MaxFrameBytes)
	options.SetParser(orderedParser{Parser: parser.NewParser(), namespace: cfg.Namespace})
	server := socket.NewServer(nil, options)
	p := &Provider{Hub: hub, cfg: cfg, origins: origins, engine: server}
	namespace := server.Of(cfg.Namespace, nil)
	namespace.Use(func(client *socket.Socket, next func(*socket.ExtendedError)) {
		user := verifiedAccount(client.Request().Request())
		if cfg.Authenticate != nil && user == "" {
			next(socket.NewExtendedError("Authentication required", nil))
			return
		}
		active, err := p.attach(client, user)
		if err != nil {
			next(socket.NewExtendedError("Connection unavailable", nil))
			return
		}
		client.SetData(active)
		next(nil)
	})
	_ = namespace.On("connection", func(args ...any) {
		if len(args) > 0 {
			if client, ok := args[0].(*socket.Socket); ok {
				if active, ok := client.Data().(session); ok {
					active.ready()
					go p.forward(client, active)
				}
			}
		}
	})
	p.handler = server.ServeHandler(options)
	_ = server.Engine().On("connection", closeWebSocketWithEngine)
	return p, nil
}

func closeWebSocketWithEngine(args ...any) {
	if len(args) == 0 {
		return
	}
	connection, ok := args[0].(engineio.Socket)
	if !ok {
		return
	}
	websocket := connection.Request().Websocket
	if websocket == nil || websocket.Conn == nil {
		return
	}
	_ = connection.Once("close", func(...any) {
		// Engine.IO may finish closing before the underlying WebSocket has
		// finished TCP shutdown. Close it at the transport, not namespace, boundary.
		_ = websocket.Conn.Close()
	})
}

func (p *Provider) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != p.cfg.Path && r.URL.Path != p.cfg.Path+"/" {
		http.NotFound(w, r)
		return
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		w.Header().Add("Vary", "Origin")
		if !p.origins.Allows(r, origin) {
			http.Error(w, "Origin is not allowed", http.StatusForbidden)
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
	if p.cfg.Authenticate != nil {
		user, valid := p.cfg.Authenticate(r)
		if !valid || user == "" {
			http.Error(w, "Authentication required", http.StatusUnauthorized)
			return
		}
		if sid := r.URL.Query().Get("sid"); sid != "" {
			if client, found := p.engine.Engine().Clients().Load(sid); found && verifiedAccount(client.Request().Request()) != user {
				http.Error(w, "Connection belongs to another account", http.StatusForbidden)
				return
			}
		}
		// Engine.IO keeps the first request for the namespace instead of the active
		// polling request. Its database-backed authentication has already run.
		r = r.WithContext(context.WithValue(r.Context(), accountKey{}, user))
	}
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") && r.URL.Query().Get("transport") == "websocket" && r.URL.Query().Get("sid") == "" {
		p.serveUpgrade(w, r)
		return
	}
	p.handler.ServeHTTP(w, r)
}

// Attach the application event handlers in namespace middleware. The library
// sends CONNECT before invoking its connection event, so attaching there can
// drop a client's first command immediately after the acknowledgement.
func (p *Provider) attach(client *socket.Socket, user string) (session, error) {
	id := string(client.Id())
	gate, _ := client.Request().Request().Context().Value(admissionKey{}).(*admission)
	ready := gate.beginNamespace()
	auth := make(map[string]string)
	if input, ok := client.Handshake().Auth.(map[string]any); ok {
		for key, value := range input {
			if text, ok := value.(string); ok {
				auth[key] = text
			}
		}
	}
	frames, err := p.ConnectWithID(id, user, auth, client.Request().Request().Header)
	if err != nil {
		ready()
		return session{}, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	connection := client.Conn()
	transportClosed := func(...any) {
		ready()
		cancel()
		p.Disconnect(id, "connection closed")
	}
	_ = connection.Once("close", transportClosed)
	_ = client.On("disconnect", func(...any) {
		_ = connection.RemoveListener("close", transportClosed)
		transportClosed()
	})
	if connection.ReadyState() != "open" {
		_ = connection.RemoveListener("close", transportClosed)
		transportClosed()
		return session{}, realtime.ErrClosed
	}
	client.OnAny(func(args ...any) {
		if len(args) == 0 {
			return
		}
		var payload any
		for index, arg := range args[1:] {
			if ticket, ok := arg.(*dispatchTicket); ok {
				defer close(ticket.done)
				if !ticket.wait(ctx) {
					return
				}
				break
			}
			if index == 0 {
				payload = arg
			}
		}
		name, _ := args[0].(string)
		if name == "" {
			return
		}
		raw, err := json.Marshal(payload)
		if err != nil {
			return
		}
		_, _ = p.Dispatch(ctx, id, realtime.Frame{Event: name, Data: raw})
	})
	return session{ctx: ctx, cancel: cancel, frames: frames, ready: ready}, nil
}

func (p *Provider) forward(client *socket.Socket, active session) {
	defer active.cancel()
	defer p.Disconnect(string(client.Id()), "connection closed")
	for {
		select {
		case <-active.ctx.Done():
			return
		case frame, open := <-active.frames:
			if !open {
				client.Disconnect(true)
				return
			}
			var payload any
			if err := json.Unmarshal(frame.Data, &payload); err == nil {
				_ = client.Emit(frame.Event, payload)
			}
		}
	}
}

func (p *Provider) Close() error {
	p.close.Do(func() {
		p.attachment.Close()
		_ = p.Hub.Close()
		p.engine.Close(nil)
	})
	return nil
}

func (p *Provider) AttachHTTPServer(ctx context.Context, server *http.Server) error {
	return p.attachment.Bind(ctx, server, p.cfg.Path, true, p)
}

// Serve runs Socket.IO on an explicitly supplied standalone listener.
func (p *Provider) Serve(ctx context.Context, listener net.Listener) error {
	return p.attachment.Serve(ctx, listener, p.cfg.Path, true, p)
}

func validPath(path string) bool {
	return strings.HasPrefix(path, "/") && !strings.HasPrefix(path, "//") && !strings.ContainsAny(path, "?\\#\r\n")
}
