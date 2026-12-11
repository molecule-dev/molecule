package conformance

import (
	"bufio"
	"context"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/realtime/sse"
)

func TestSSEStandaloneListenerLifecycle(t *testing.T) {
	for _, trigger := range []string{"Close", "Cancel"} {
		t.Run(trigger, func(t *testing.T) {
			provider, err := sse.New(sse.Config{Path: "/go-standalone-sse"})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = provider.Close() })
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = listener.Close() })
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			done := make(chan error, 1)
			go func() { done <- provider.Serve(ctx, listener) }()
			base := "http://" + listener.Addr().String()
			client := &http.Client{Timeout: 3 * time.Second}
			response, err := client.Get(base + "/go-missing")
			if err != nil {
				t.Fatal(err)
			}
			_ = response.Body.Close()
			if response.StatusCode != http.StatusNotFound {
				t.Fatalf("standalone server exposed an unregistered route: %d", response.StatusCode)
			}
			stream, err := client.Get(base + "/go-standalone-sse")
			if err != nil {
				t.Fatal(err)
			}
			defer stream.Body.Close()
			line, err := bufio.NewReader(stream.Body).ReadString('\n')
			if err != nil || stream.StatusCode != http.StatusOK ||
				!strings.HasPrefix(stream.Header.Get("Content-Type"), "text/event-stream") || line != "event: connected\n" {
				t.Fatal("standalone listener did not establish an SSE stream")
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
				t.Fatal("standalone listener did not stop")
			}
			if connection, err := net.DialTimeout("tcp", listener.Addr().String(), time.Second); err == nil {
				_ = connection.Close()
				t.Fatal("standalone listener remained open after shutdown")
			}
		})
	}
}
