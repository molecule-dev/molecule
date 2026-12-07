package mockserver

import (
	"context"
	"errors"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

type StateName string

const (
	Success      StateName = "success"
	Empty        StateName = "empty"
	Error        StateName = "error"
	Unauthorized StateName = "unauthorized"
)

type State struct {
	Name       StateName
	Delay      time.Duration
	StatusCode int
}

type Config struct {
	Fixtures []Fixture
	Default  State
	Host     string
	Port     int
}

type Server struct {
	URL       string
	mu        sync.RWMutex
	routes    []route
	state     State
	overrides map[string]State
	http      *http.Server
}

func validState(value StateName) bool {
	switch value {
	case Success, Empty, Error, Unauthorized:
		return true
	default:
		return false
	}
}

func normalized(state State) (State, error) {
	if state.Name == "" {
		state.Name = Success
	}
	if !validState(state.Name) || state.Delay < 0 || state.StatusCode != 0 && (state.StatusCode < 200 || state.StatusCode > 599) {
		return State{}, errors.New("mock server: invalid response state")
	}
	state.Delay = min(60*time.Second, state.Delay)
	return state, nil
}

func New(config Config) (*Server, error) {
	routes, err := fixtures(config.Fixtures)
	if err != nil {
		return nil, err
	}
	state, err := normalized(config.Default)
	if err != nil {
		return nil, err
	}
	return &Server{routes: routes, state: state, overrides: make(map[string]State)}, nil
}

func Start(ctx context.Context, config Config) (*Server, error) {
	server, err := New(config)
	if err != nil {
		return nil, err
	}
	host := config.Host
	if host == "" {
		host = "127.0.0.1"
	}
	listener, err := (&net.ListenConfig{}).Listen(ctx, "tcp", net.JoinHostPort(host, strconv.Itoa(config.Port)))
	if err != nil {
		return nil, err
	}
	server.URL = "http://" + listener.Addr().String()
	server.http = &http.Server{Handler: server, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = server.http.Serve(listener) }()
	return server, nil
}

func (s *Server) Close(ctx context.Context) error {
	if s.http == nil {
		return nil
	}
	if err := s.http.Shutdown(ctx); err != nil {
		_ = s.http.Close()
		return err
	}
	return nil
}

func (s *Server) SetState(method, path string, state State) error {
	value, err := normalized(state)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.overrides[keyFor(method, path)] = value
	return nil
}

func (s *Server) ClearState(method, path string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.overrides, keyFor(method, path))
}

func (s *Server) SetDefault(state State) error {
	value, err := normalized(state)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.state = value
	return nil
}

func requestOption(r *http.Request, key, header string) string {
	if values := r.URL.Query()[key]; len(values) == 1 && values[0] != "" {
		return values[0]
	}
	return r.Header.Get(header)
}

func (s *Server) responseState(w http.ResponseWriter, r *http.Request, routeKey string) State {
	s.mu.RLock()
	state, exists := s.overrides[routeKey]
	if !exists {
		state = s.state
	}
	s.mu.RUnlock()
	if exists {
		return state
	}
	if raw := requestOption(r, "_state", "X-Mock-State"); raw != "" {
		if name := StateName(strings.ToLower(strings.TrimSpace(raw))); validState(name) {
			state.Name = name
		} else {
			w.Header().Set("X-Mock-Invalid-State", raw)
		}
	}
	if millis, err := strconv.ParseInt(requestOption(r, "_delay", "X-Mock-Delay"), 10, 64); err == nil && millis >= 0 {
		state.Delay = time.Duration(min(millis, 60_000)) * time.Millisecond
	}
	if status, err := strconv.Atoi(requestOption(r, "_status", "X-Mock-Status")); err == nil && status >= 200 && status <= 599 {
		state.StatusCode = status
	}
	return state
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-Mock-State, X-Mock-Delay, X-Mock-Status")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
	if r.Method == http.MethodOptions {
		w.WriteHeader(204)
		return
	}
	path := r.URL.EscapedPath()
	if path != "/api" && !strings.HasPrefix(strings.ToLower(path), "/api/") {
		http.NotFound(w, r)
		return
	}
	var matched *route
	for i := range s.routes {
		entry := &s.routes[i]
		if entry.method == r.Method && entry.pattern.MatchString(path) {
			matched = entry
			break
		}
	}
	key := keyFor(r.Method, path)
	if matched != nil {
		key = matched.key
	}
	state := s.responseState(w, r, key)
	if state.Delay > 0 {
		timer := time.NewTimer(state.Delay)
		defer timer.Stop()
		select {
		case <-r.Context().Done():
			return
		case <-timer.C:
		}
	}
	status, body := response(matched, r.Method, state)
	if status == 204 || status == 304 {
		w.WriteHeader(status)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func response(matched *route, method string, state State) (int, []byte) {
	status, body := 200, []byte(`{}`)
	switch state.Name {
	case Unauthorized:
		status, body = 401, []byte(`{"error":"Unauthorized"}`)
	case Error:
		status, body = 500, []byte(`{"error":"Internal server error"}`)
		if matched != nil {
			body = matched.failure
		}
	case Empty:
		if matched != nil {
			body = matched.empty
		} else if method == "GET" {
			body = []byte(`[]`)
		}
	default:
		if matched != nil {
			body = matched.success
		}
		if matched == nil && method == "GET" {
			body = []byte(`[]`)
		}
		if method == "DELETE" {
			status = 204
		} else if matched != nil && method == "POST" {
			status = 201
		}
	}
	if state.StatusCode != 0 {
		status = state.StatusCode
	}
	return status, body
}
