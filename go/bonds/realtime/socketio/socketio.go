// Package socketio provides Molecule rooms over Socket.IO and Engine.IO v4.
package socketio

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"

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
	AllowUnrestrictedJoins                             bool
	Authenticate                                       func(*http.Request) (string, bool)
}

type Provider struct {
	*realtimehub.Hub
	cfg     Config
	engine  *socket.Server
	handler http.Handler
	origins httpmiddleware.OriginPolicy
	close   sync.Once
}

var _ realtime.Provider = (*Provider)(nil)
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
	server := socket.NewServer(nil, options)
	p := &Provider{Hub: hub, cfg: cfg, origins: origins, engine: server}
	namespace := server.Of(cfg.Namespace, nil)
	if cfg.Authenticate != nil {
		namespace.Use(func(client *socket.Socket, next func(*socket.ExtendedError)) {
			user, valid := cfg.Authenticate(client.Request().Request())
			if !valid || user == "" {
				next(socket.NewExtendedError("Authentication required", nil))
				return
			}
			client.SetData(user)
			next(nil)
		})
	}
	_ = namespace.On("connection", func(args ...any) {
		if len(args) > 0 {
			if client, ok := args[0].(*socket.Socket); ok {
				p.connect(client)
			}
		}
	})
	p.handler = server.ServeHandler(options)
	return p, nil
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
		if user, valid := p.cfg.Authenticate(r); !valid || user == "" {
			http.Error(w, "Authentication required", http.StatusUnauthorized)
			return
		}
	}
	p.handler.ServeHTTP(w, r)
}

func (p *Provider) connect(client *socket.Socket) {
	id := string(client.Id())
	user, _ := client.Data().(string)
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
		client.Disconnect(true)
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	_ = client.On("disconnect", func(...any) {
		cancel()
		p.Disconnect(id, "connection closed")
	})
	client.OnAny(func(args ...any) {
		if len(args) == 0 {
			return
		}
		name, _ := args[0].(string)
		if name == "" {
			return
		}
		var payload any
		if len(args) > 1 {
			payload = args[1]
		}
		raw, err := json.Marshal(payload)
		if err != nil {
			return
		}
		_, _ = p.Dispatch(ctx, id, realtime.Frame{Event: name, Data: raw})
	})
	go func() {
		defer cancel()
		defer p.Disconnect(id, "connection closed")
		for {
			select {
			case <-ctx.Done():
				return
			case frame, open := <-frames:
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
	}()
}

func (p *Provider) Close() error {
	p.close.Do(func() {
		_ = p.Hub.Close()
		p.engine.Close(nil)
	})
	return nil
}

func validPath(path string) bool {
	return strings.HasPrefix(path, "/") && !strings.HasPrefix(path, "//") && !strings.ContainsAny(path, "?\\#\r\n")
}
