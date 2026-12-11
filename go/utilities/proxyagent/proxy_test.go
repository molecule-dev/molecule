package proxyagent

import (
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestProxyEnvironmentAndTransportCache(t *testing.T) {
	env := map[string]string{
		"HTTP_PROXY": "http://go-http.example:3128", "HTTPS_PROXY": "https://go-https.example:8443",
		"ALL_PROXY": "socks5://go-fallback.example:1080", "NO_PROXY": "go-exact.example:443,.go-suffix.example,[::1]:443",
	}
	resolver := New(Config{LookupEnv: func(name string) string { return env[name] }})
	for _, test := range []struct{ target, want string }{
		{"http://go-target.example", "http://go-http.example:3128"},
		{"https://go-target.example", "https://go-https.example:8443"},
		{"https://go-exact.example", ""},
		{"https://go-exact.example:8443", "https://go-https.example:8443"},
		{"https://child.go-suffix.example", ""},
		{"https://[::1]", ""},
		{"invalid.example", ""},
		{"ws://go-target.example", "socks5://go-fallback.example:1080"},
	} {
		proxy, err := resolver.ProxyURL(test.target)
		got := ""
		if proxy != nil {
			got = proxy.String()
		}
		if err != nil || got != test.want {
			t.Errorf("proxy result for %s diverged from config: %v", test.target, err)
		}
	}
	env["https_proxy"] = "go-lower.example:3128"
	left, err := resolver.Transport("https://go-target.example", Options{})
	if err != nil || left == nil {
		t.Fatal("lowercase proxy value did not resolve")
	}
	right, _ := resolver.Transport("https://go-other.example", Options{})
	oneShot, _ := resolver.Transport("https://go-other.example", Options{DisableKeepAlive: true})
	if left != right || left == oneShot || left.DisableKeepAlives || !oneShot.DisableKeepAlives {
		t.Fatal("transport cache did not reuse a protocol and keep-alive policy")
	}
	resolver.Reset()
	refreshed, err := resolver.Transport("https://go-other.example", Options{})
	if err != nil || refreshed == left {
		t.Fatal("reset did not drop and close cached idle transports")
	}
	env["no_proxy"] = "*"
	if bypass, err := resolver.Transport("https://go-other.example", Options{}); err != nil || bypass != nil {
		t.Fatal("explicit proxy bypass changed the SDK transport selection")
	}
	delete(env, "no_proxy")
	env["https_proxy"] = "unsupported://go-endpoint"
	if _, err := resolver.ProxyURL("https://go-other.example"); !errors.Is(err, ErrProxy) {
		t.Fatal("invalid configured proxy did not fail closed")
	}
}

func TestLiveHTTPSConnectionThroughAuthenticatedProxy(t *testing.T) {
	origin := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Proxy-Authorization") != "" {
			t.Error("proxy authorization reached the origin")
		}
		_, _ = io.WriteString(w, "go-proxied")
	}))
	defer origin.Close()
	authority := origin.Listener.Addr().String()
	var count atomic.Int64
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect || r.Host != authority || r.Header.Get("Proxy-Authorization") != "Basic Z28tdXNlcjpnbw==" {
			t.Error("CONNECT method, origin or proxy authorization did not match")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		upstream, err := net.Dial("tcp", authority)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		defer upstream.Close()
		downstream, buffer, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error("could not open the fixture tunnel")
			return
		}
		defer downstream.Close()
		if _, err := buffer.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
			return
		}
		if err := buffer.Flush(); err != nil {
			return
		}
		count.Add(1)
		done := make(chan struct{})
		go func() {
			_, _ = io.Copy(upstream, buffer)
			_ = upstream.Close()
			close(done)
		}()
		_, _ = io.Copy(downstream, upstream)
		_ = downstream.Close()
		<-done
	}))
	defer proxy.Close()
	resolver := New(Config{BaseTransport: origin.Client().Transport.(*http.Transport), LookupEnv: func(key string) string {
		if key == "HTTPS_PROXY" {
			return strings.Replace(proxy.URL, "http://", "http://go-user:go@", 1)
		}
		return ""
	}})
	defer resolver.Reset()
	transport, err := resolver.Transport(origin.URL, Options{})
	if err != nil || transport == nil {
		t.Fatalf("could not resolve the loopback fixture proxy: %v", err)
	}
	client := &http.Client{Transport: transport}
	for range 2 {
		request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, origin.URL, nil)
		if err != nil {
			t.Fatal(err)
		}
		response, err := client.Do(request)
		if err != nil {
			t.Fatal("the real proxy tunnel did not deliver a request")
		}
		body, err := io.ReadAll(response.Body)
		_ = response.Body.Close()
		if err != nil || string(body) != "go-proxied" {
			t.Fatal("tunnel changed origin content")
		}
	}
	if count.Load() != 1 {
		t.Fatal("the second request did not reuse the original TLS tunnel")
	}
}
