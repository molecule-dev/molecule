package browsercapture

import (
	"context"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/internal/publicnet"
)

type dialContext = func(context.Context, string, string) (net.Conn, error)

type captureProxy struct {
	address string
	close   func()
}

func startProxy(ctx context.Context, allowPrivate bool) (captureProxy, error) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return captureProxy{}, err
	}
	proxyCtx, cancel := context.WithCancel(ctx)
	dialer := &net.Dialer{Timeout: 8 * time.Second}
	dial := dialContext(dialer.DialContext)
	if !allowPrivate {
		dial = publicnet.Dial(net.DefaultResolver, dial)
	}
	transport := &http.Transport{
		DialContext: dial, DisableCompression: true, TLSHandshakeTimeout: 8 * time.Second,
		ResponseHeaderTimeout: 10 * time.Second, MaxIdleConns: 16, MaxIdleConnsPerHost: 4, MaxConnsPerHost: 12,
		IdleConnTimeout: 2 * time.Second, MaxResponseHeaderBytes: 1 << 20,
	}
	server := &http.Server{
		ReadHeaderTimeout: 4 * time.Second, IdleTimeout: 3 * time.Second, MaxHeaderBytes: 32 << 10,
		ErrorLog:    log.New(io.Discard, "", 0),
		BaseContext: func(net.Listener) context.Context { return proxyCtx },
		Handler: http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			if req.Method == http.MethodConnect {
				serveTunnel(w, req, dial, proxyCtx)
				return
			}
			serveRequest(w, req, transport)
		}),
	}
	go func() { _ = server.Serve(listener) }()
	return captureProxy{address: listener.Addr().String(), close: func() {
		cancel()
		_ = server.Close()
		transport.CloseIdleConnections()
	}}, nil
}

func serveRequest(w http.ResponseWriter, inbound *http.Request, transport *http.Transport) {
	if inbound.URL.Scheme != "http" || inbound.URL.Hostname() == "" || inbound.URL.User != nil || inbound.URL.Opaque != "" {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	out := inbound.Clone(inbound.Context())
	out.RequestURI = ""
	out.Host = out.URL.Host
	if inbound.Body != nil {
		out.Body = http.MaxBytesReader(w, inbound.Body, 8<<20)
	}
	removeHopHeaders(out.Header)
	response, err := transport.RoundTrip(out)
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	defer response.Body.Close()
	const maxResourceBytes = 32 << 20
	if response.ContentLength > maxResourceBytes {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	removeHopHeaders(response.Header)
	for name, values := range response.Header {
		for _, value := range values {
			w.Header().Add(name, value)
		}
	}
	w.WriteHeader(response.StatusCode)
	_, _ = io.Copy(w, io.LimitReader(response.Body, maxResourceBytes))
}

func serveTunnel(w http.ResponseWriter, req *http.Request, dial dialContext, ctx context.Context) {
	if _, _, err := net.SplitHostPort(req.Host); err != nil {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	upstream, err := dial(req.Context(), "tcp", req.Host)
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	defer upstream.Close()
	client, buffered, err := http.NewResponseController(w).Hijack()
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	defer client.Close()
	interrupt := context.AfterFunc(ctx, func() {
		_ = client.Close()
		_ = upstream.Close()
	})
	defer interrupt()
	if _, err := buffered.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil || buffered.Flush() != nil {
		return
	}
	uploaded := make(chan struct{})
	go func() {
		_, _ = io.Copy(upstream, buffered)
		_ = upstream.Close()
		close(uploaded)
	}()
	_, _ = io.Copy(client, upstream)
	_ = client.Close()
	<-uploaded
}

func removeHopHeaders(header http.Header) {
	for _, connection := range header.Values("Connection") {
		for name := range strings.SplitSeq(connection, ",") {
			header.Del(strings.TrimSpace(name))
		}
	}
	for _, name := range []string{"Connection", "Proxy-Connection", "Proxy-Authenticate", "Proxy-Authorization", "Keep-Alive", "TE", "Trailer", "Transfer-Encoding", "Upgrade"} {
		header.Del(name)
	}
}
