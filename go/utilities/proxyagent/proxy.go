// Package proxyagent resolves standard proxy environment variables and reuses HTTP transports.
package proxyagent

import (
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

var ErrProxy = errors.New("proxy agent: configured proxy URL is invalid or unsupported")

type Options struct {
	// DisableKeepAlive turns off connection pooling for this proxy transport.
	DisableKeepAlive bool
}

type Config struct {
	LookupEnv     func(string) string
	BaseTransport *http.Transport
}

type Resolver struct {
	lookup     func(string) string
	base       *http.Transport
	mu         sync.Mutex
	transports map[transportKey]*http.Transport
}

type transportKey struct {
	url              string
	protocol         string
	disableKeepAlive bool
}

var standard = New(Config{})
var portSuffix = regexp.MustCompile("^(.+):([0-9]+)$")

func New(config Config) *Resolver {
	lookup := config.LookupEnv
	if lookup == nil {
		lookup = os.Getenv
	}
	transport := config.BaseTransport
	if transport == nil {
		if standard, ok := http.DefaultTransport.(*http.Transport); ok {
			transport = standard
		} else {
			dialer := &net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}
			transport = &http.Transport{DialContext: dialer.DialContext, TLSHandshakeTimeout: 10 * time.Second}
		}
	}
	return &Resolver{lookup: lookup, base: transport.Clone(), transports: make(map[transportKey]*http.Transport)}
}

func ProxyURL(target string) (*url.URL, error) { return standard.ProxyURL(target) }
func ShouldProxy(target string) (bool, error)  { return standard.ShouldProxy(target) }
func Transport(target string, options Options) (*http.Transport, error) {
	return standard.Transport(target, options)
}
func Reset() { standard.Reset() }

func (r *Resolver) setting(key string) string {
	if value := r.lookup(key); value != "" {
		return value
	}
	return r.lookup(strings.ToUpper(key))
}

func (r *Resolver) ProxyURL(target string) (*url.URL, error) {
	parsed, err := url.Parse(target)
	if err != nil || parsed.Hostname() == "" || parsed.Scheme == "" {
		return nil, nil
	}
	return r.resolve(parsed)
}

// Proxy implements the net/http.Transport Proxy callback.
func (r *Resolver) Proxy(request *http.Request) (*url.URL, error) {
	if request == nil || request.URL == nil {
		return nil, nil
	}
	return r.resolve(request.URL)
}

// EnvironmentTransport makes a transport that resolves each request destination.
func (r *Resolver) EnvironmentTransport() *http.Transport {
	transport := r.base.Clone()
	transport.Proxy = r.Proxy
	return transport
}

func (r *Resolver) resolve(target *url.URL) (*url.URL, error) {
	if target.Scheme == "" || target.Hostname() == "" {
		return nil, nil
	}
	scheme := strings.ToLower(target.Scheme)
	port, err := strconv.Atoi(target.Port())
	if err != nil || port == 0 {
		switch scheme {
		case "http", "ws":
			port = 80
		case "https", "wss":
			port = 443
		case "ftp":
			port = 21
		case "gopher":
			port = 70
		}
	}
	host := strings.ToLower(target.Hostname())
	if strings.ContainsRune(host, ':') {
		host = "[" + host + "]"
	}
	if excluded(r.setting("no_proxy"), host, port) {
		return nil, nil
	}
	raw := r.setting(scheme + "_proxy")
	if raw == "" {
		raw = r.setting("all_proxy")
	}
	if raw == "" {
		return nil, nil
	}
	if scheme == "http" && r.lookup("REQUEST_METHOD") != "" {
		return nil, ErrProxy
	}
	if !strings.Contains(raw, "://") {
		raw = scheme + "://" + raw
	}
	proxy, err := url.Parse(raw)
	if err != nil || proxy.Hostname() == "" || proxy.RawQuery != "" || proxy.Fragment != "" {
		return nil, ErrProxy
	}
	switch proxy.Scheme {
	case "http", "https", "socks5", "socks5h":
		return proxy, nil
	default:
		return nil, ErrProxy
	}
}

func excluded(raw, host string, port int) bool {
	for _, entry := range strings.FieldsFunc(strings.ToLower(raw), func(ch rune) bool { return ch == ',' || unicode.IsSpace(ch) }) {
		name := entry
		if field := portSuffix.FindStringSubmatch(entry); field != nil {
			requested, err := strconv.Atoi(field[2])
			if err != nil || requested > 0 && requested != port {
				continue
			}
			name = field[1]
		}
		switch {
		case strings.HasPrefix(name, "*"):
			if strings.HasSuffix(host, name[1:]) {
				return true
			}
		case strings.HasPrefix(name, "."):
			if strings.HasSuffix(host, name) {
				return true
			}
		case name == host:
			return true
		}
	}
	return false
}

func (r *Resolver) ShouldProxy(target string) (bool, error) {
	proxy, err := r.ProxyURL(target)
	return proxy != nil, err
}

// Transport returns nil when the endpoint has no configured proxy.
func (r *Resolver) Transport(target string, options Options) (*http.Transport, error) {
	endpoint, err := url.Parse(target)
	if err != nil || endpoint.Hostname() == "" || endpoint.Scheme == "" {
		return nil, nil
	}
	proxy, err := r.resolve(endpoint)
	if err != nil || proxy == nil {
		return nil, err
	}
	key := transportKey{proxy.String(), endpoint.Scheme, options.DisableKeepAlive}
	r.mu.Lock()
	defer r.mu.Unlock()
	if compiled := r.transports[key]; compiled != nil {
		return compiled, nil
	}
	transport := r.base.Clone()
	transport.Proxy = http.ProxyURL(proxy)
	transport.DisableKeepAlives = options.DisableKeepAlive
	r.transports[key] = transport
	return transport, nil
}

func (r *Resolver) Reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, transport := range r.transports {
		transport.CloseIdleConnections()
	}
	clear(r.transports)
}
