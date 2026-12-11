package mockserver

import (
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/utilities/validation"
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
	// NoDelay explicitly clears an inherited request delay.
	NoDelay bool
}

type Config struct {
	AppType      string
	Fixtures     []Fixture
	FixturesPath string
	// Router optionally contributes the routes registered on an API router.
	Router chi.Routes
	// PaginatedRoutes identifies GET paths that use the data and total envelope.
	PaginatedRoutes []string
	// EndpointStates sets initial overrides by "METHOD /path" fixture keys.
	// The path can include the /api prefix.
	EndpointStates map[string]State
	Default        State
	Host           string
	Port           int
}

type Server struct {
	URL       string
	mu        sync.RWMutex
	routes    []route
	state     State
	overrides map[string]State
	http      *http.Server
	handler   http.Handler
	appType   string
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
	if !validState(state.Name) || state.Delay < 0 || state.NoDelay && state.Delay != 0 || state.StatusCode != 0 && (state.StatusCode < 200 || state.StatusCode > 599) {
		return State{}, errors.New("mock server: invalid response state")
	}
	state.Delay = min(MaxMockDelay, state.Delay)
	return state, nil
}

func New(config Config) (*Server, error) {
	values, err := BuildFixtureSet(config)
	if err != nil {
		return nil, err
	}
	if config.AppType == "" && config.Fixtures == nil && config.FixturesPath != "" {
		config.AppType = filepath.Base(config.FixturesPath)
	}
	routes, err := fixtures(values)
	if err != nil {
		return nil, err
	}
	state, err := normalized(config.Default)
	if err != nil {
		return nil, err
	}
	overrides, err := initialStates(config.EndpointStates, routes)
	if err != nil {
		return nil, err
	}
	parser, err := httpmiddleware.NewExpressJSONParser(httpmiddleware.ExpressJSONOptions{OnError: writeFixtureParserError})
	if err != nil {
		return nil, err
	}
	server := &Server{routes: routes, state: state, overrides: overrides, appType: config.AppType}
	server.handler = parser(http.HandlerFunc(server.serveHTTP))
	return server, nil
}

func initialStates(states map[string]State, routes []route) (map[string]State, error) {
	overrides := make(map[string]State, len(states))
	if len(states) == 0 {
		return overrides, nil
	}
	known := make(map[string]bool, len(routes))
	for _, route := range routes {
		known[route.key] = true
	}
	for key, state := range states {
		method, path, separated := strings.Cut(key, " ")
		if !separated {
			return nil, errors.New("mock server: endpoint state keys must use METHOD /path")
		}
		canonical := keyFor(method, path)
		if !known[canonical] {
			return nil, errors.New("mock server: endpoint state refers to an unknown fixture")
		}
		if _, duplicate := overrides[canonical]; duplicate {
			return nil, errors.New("mock server: duplicate endpoint state")
		}
		value, err := normalized(state)
		if err != nil {
			return nil, err
		}
		overrides[canonical] = value
	}
	return overrides, nil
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
	state := s.state
	override, exists := s.overrides[routeKey]
	s.mu.RUnlock()
	if raw := requestOption(r, "_state", "X-Mock-State"); raw != "" {
		if name := stateName(raw); validState(name) {
			state.Name = name
		} else {
			w.Header().Set("X-Mock-Invalid-State", raw)
		}
	}
	if raw := requestOption(r, "_delay", "X-Mock-Delay"); raw != "" {
		if millis := validation.QueryNumber(raw); millis >= 0 {
			state.Delay = time.Duration(min(millis, float64(MaxMockDelay/time.Millisecond)) * float64(time.Millisecond))
		}
	}
	if status := validation.QueryNumber(requestOption(r, "_status", "X-Mock-Status")); status >= 200 && status <= 599 && status == math.Trunc(status) {
		state.StatusCode = int(status)
	}
	if exists {
		state.Name = override.Name
		if override.Delay != 0 || override.NoDelay {
			state.Delay = override.Delay
		}
		if override.StatusCode != 0 {
			state.StatusCode = override.StatusCode
		}
	}
	return state
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if s.handler != nil {
		s.handler.ServeHTTP(w, r)
		return
	}
	s.serveHTTP(w, r)
}

func writeFixtureParserError(w http.ResponseWriter, _ *http.Request, status int) {
	message := http.StatusText(status)
	if status == http.StatusRequestEntityTooLarge {
		message = "Payload Too Large"
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Security-Policy", "default-src 'none'")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Error</title>\n</head>\n<body>\n<pre>%s</pre>\n</body>\n</html>\n", message)
}

func (s *Server) serveHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Mock-State, X-Mock-Delay, X-Mock-Status")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS, PATCH")
	w.Header().Set("Access-Control-Max-Age", "86400")
	if r.Method == http.MethodOptions {
		w.WriteHeader(204)
		return
	}
	path := r.URL.EscapedPath()
	if (r.Method == http.MethodGet || r.Method == http.MethodHead) && strings.EqualFold(strings.TrimSuffix(path, "/"), "/health") {
		body, _ := json.Marshal(struct {
			Status    string `json:"status"`
			AppType   string `json:"appType"`
			Endpoints int    `json:"endpoints"`
		}{"ok", s.appType, len(s.routes)})
		writeFixture(w, r, http.StatusOK, body)
		return
	}
	if !strings.EqualFold(path, "/api") && !strings.HasPrefix(strings.ToLower(path), "/api/") {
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
	key := ""
	if matched != nil {
		key = matched.key
	} else {
		w.Header().Set("X-Mock-Unmatched", "true")
	}
	state := s.responseState(w, r, key)
	if matched != nil && ApplyDelay(r.Context(), state) != nil {
		return
	}
	status, body := response(matched, r.Method, state)
	writeFixture(w, r, status, body)
}

func writeFixture(w http.ResponseWriter, r *http.Request, status int, body []byte) {
	if len(body) == 0 || string(body) == "null" {
		w.WriteHeader(status)
		return
	}
	// Express uses a weak entity tag built from the actual response bytes.
	digest := sha1.Sum(body)
	tag := `"` + strconv.FormatInt(int64(len(body)), 16) + "-" + base64.RawStdEncoding.EncodeToString(digest[:]) + `"`
	w.Header().Set("ETag", "W/"+tag)
	if status >= 200 && status < 300 && (r.Method == http.MethodGet || r.Method == http.MethodHead) && fixtureFresh(r, tag) {
		status = http.StatusNotModified
	}
	if status == http.StatusNoContent || status == http.StatusNotModified {
		w.WriteHeader(status)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if status == http.StatusResetContent {
		w.Header().Set("Content-Length", "0")
		w.WriteHeader(status)
		return
	}
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func fixtureFresh(r *http.Request, tag string) bool {
	for directive := range strings.SplitSeq(r.Header.Get("Cache-Control"), ",") {
		if strings.EqualFold(strings.TrimSpace(directive), "no-cache") {
			return false
		}
	}
	for candidate := range strings.SplitSeq(r.Header.Get("If-None-Match"), ",") {
		candidate = strings.TrimSpace(candidate)
		if candidate == "*" || strings.TrimPrefix(candidate, "W/") == tag {
			return true
		}
	}
	return false
}

func response(matched *route, method string, state State) (int, []byte) {
	if matched == nil {
		switch {
		case state.Name == Error:
			return 500, []byte(`{"error":"Internal server error"}`)
		case state.Name == Unauthorized:
			return 401, []byte(`{"error":"Unauthorized"}`)
		case method == http.MethodGet:
			return 200, []byte(`[]`)
		case method == http.MethodDelete:
			return 204, nil
		default:
			return 200, []byte(`{}`)
		}
	}
	return ResponseStatus(state, method), matched.responses.selectBody(state, method)
}
