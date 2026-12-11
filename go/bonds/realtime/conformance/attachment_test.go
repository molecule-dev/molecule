package conformance

import (
	"context"
	"errors"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/bonds/realtime/socketio"
	"github.com/molecule-dev/molecule/go/bonds/realtime/sse"
	"github.com/molecule-dev/molecule/go/bonds/realtime/ws"
	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/defaulthttp"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

type attachingProvider interface {
	realtime.Provider
	realtime.HTTPAttacher
}

type standaloneProvider interface {
	realtime.Provider
	Serve(context.Context, net.Listener) error
}

func TestStandaloneSocketListeners(t *testing.T) {
	for _, fixture := range []struct {
		name, path string
		open       func() (standaloneProvider, error)
		dial       func(*testing.T, context.Context, string, string, <-chan string) connection
	}{
		{"ws", "/go-ws", func() (standaloneProvider, error) {
			return ws.New(ws.Config{Path: "/go-ws", Authenticate: authenticate})
		}, socketClient},
		{"socketio", "/go-socket.io/", func() (standaloneProvider, error) {
			return socketio.New(socketio.Config{Path: "/go-socket.io", Authenticate: authenticate})
		}, socketIOClient},
	} {
		for _, trigger := range []string{"Close", "Cancel"} {
			t.Run(fixture.name+"/"+trigger, func(t *testing.T) {
				provider, err := fixture.open()
				if err != nil {
					t.Fatal(err)
				}
				defer provider.Close()
				listener, err := net.Listen("tcp", "127.0.0.1:0")
				if err != nil {
					t.Fatal(err)
				}
				defer listener.Close()
				ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
				defer cancel()
				opened, closed := make(chan string, 1), make(chan string, 1)
				provider.OnConnection(func(client string) { opened <- client })
				provider.OnDisconnection(func(client, _ string) { closed <- client })
				done := make(chan error, 1)
				go func() { done <- provider.Serve(ctx, listener) }()
				address := "http://" + listener.Addr().String() + fixture.path
				client := fixture.dial(t, ctx, address+"?marker=go-join", "go-owner", opened)
				defer client.close()
				if client.id == "" {
					t.Fatal("the standalone transport did not accept the authenticated client")
				}
				if trigger == "Close" {
					if err := provider.Close(); err != nil {
						t.Fatal(err)
					}
				} else {
					cancel()
				}
				select {
				case err := <-done:
					if err != nil {
						t.Fatal(err)
					}
				case <-time.After(3 * time.Second):
					t.Fatal("the standalone listener did not stop")
				}
				select {
				case id := <-closed:
					if id != client.id {
						t.Fatal("the transport disconnected the wrong client")
					}
				case <-time.After(3 * time.Second):
					t.Fatal("the standalone transport left its client attached")
				}
				if conn, err := net.DialTimeout("tcp", listener.Addr().String(), time.Second); err == nil {
					_ = conn.Close()
					t.Fatal("the standalone port remained reachable after shutdown")
				}
			})
		}
	}
}

func TestBondedRealtimeSharesLiveAPIPort(t *testing.T) {
	for _, fixture := range []struct {
		name, path string
		open       func() (attachingProvider, error)
		dial       func(*testing.T, context.Context, string, string, <-chan string) connection
	}{
		{"sse", "/go-sse", func() (attachingProvider, error) {
			return sse.New(sse.Config{Path: "/go-sse", Authenticate: authenticate})
		}, sseClient},
		{"ws", "/go-ws", func() (attachingProvider, error) {
			return ws.New(ws.Config{Path: "/go-ws", Authenticate: authenticate})
		}, socketClient},
		{"socketio", "/go-socket.io/", func() (attachingProvider, error) {
			return socketio.New(socketio.Config{Path: "/go-socket.io", Authenticate: authenticate})
		}, socketIOClient},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			provider, err := fixture.open()
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = provider.Close() })
			clients := make(chan string, 1)
			provider.OnConnection(func(client string) { clients <- client })
			options := defaulthttp.Options{
				Setup: func(_ context.Context, registry *bond.Registry) error {
					cors, err := httpmiddleware.NewHonoCORS(httpmiddleware.HonoCORSDefaults(nil))
					if err != nil {
						return err
					}
					return errors.Join(
						bond.Register[realtime.Provider](registry, realtime.Category, provider),
						bond.Register(registry, httpmiddleware.BodyParserCategory, httpmiddleware.HonoBodyParser),
						bond.Register(registry, httpmiddleware.CookieParserCategory, httpmiddleware.HonoCookieParser),
						bond.Register(registry, httpmiddleware.CORSCategory, cors),
					)
				},
				Mount: func(_ context.Context, router chi.Router) error {
					router.Get("/go-realtime-api", func(w http.ResponseWriter, _ *http.Request) {
						w.WriteHeader(http.StatusNoContent)
					})
					return nil
				},
			}
			server, err := defaulthttp.NewHTTPServer(t.Context(), "127.0.0.1:0", options, provider.AttachHTTPServer)
			if err != nil {
				t.Fatal(err)
			}
			if err := provider.AttachHTTPServer(t.Context(), new(http.Server)); !errors.Is(err, realtime.ErrInvalid) {
				t.Fatal("the transport could silently rebind to a second server")
			}
			listener, err := new(net.ListenConfig).Listen(t.Context(), "tcp", server.Addr)
			if err != nil {
				t.Fatal(err)
			}
			result := make(chan error, 1)
			go func() { result <- server.Serve(listener) }()
			t.Cleanup(func() {
				_ = server.Close()
				if err := <-result; !errors.Is(err, http.ErrServerClosed) {
					t.Error(err)
				}
			})
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			address := "http://" + listener.Addr().String()
			expect := func(path string, status int) {
				t.Helper()
				request, err := http.NewRequestWithContext(ctx, http.MethodGet, address+path, nil)
				if err != nil {
					t.Fatal(err)
				}
				response, err := http.DefaultClient.Do(request)
				if err != nil {
					t.Fatal(err)
				}
				response.Body.Close()
				if response.StatusCode != status {
					t.Fatalf("%s returned %d, expected %d", path, response.StatusCode, status)
				}
			}
			expect("/api/go-realtime-api", http.StatusNoContent)
			expect(fixture.path, http.StatusUnauthorized)
			live := fixture.dial(t, ctx, address+fixture.path+"?marker=go-join", "go-owner", clients)
			defer live.close()
			if live.id == "" {
				t.Fatal("the bonded transport did not establish a live connection on the API listener")
			}
			if err := provider.Close(); err != nil {
				t.Fatal(err)
			}
			expect(fixture.path, http.StatusNotFound)
			expect("/health", http.StatusOK)
		})
	}
}
