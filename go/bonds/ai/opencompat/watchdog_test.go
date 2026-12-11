package opencompat_test

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
)

func TestCompatibleStreamStallPhases(t *testing.T) {
	for _, phase := range []ai.StreamPhase{ai.BeforeContent, ai.AfterContent} {
		t.Run(string(phase), func(t *testing.T) {
			var attempts atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
				attempts.Add(1)
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(200)
				response := http.NewResponseController(w)
				if phase == ai.AfterContent {
					_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"go-text\"}}]}\n\n")
					_ = response.Flush()
					<-request.Context().Done()
					return
				}
				ticker := time.NewTicker(5 * time.Millisecond)
				defer ticker.Stop()
				for {
					_, _ = io.WriteString(w, ": go-keepalive\n\n")
					if response.Flush() != nil {
						return
					}
					select {
					case <-ticker.C:
					case <-request.Context().Done():
						return
					}
				}
			}))
			defer server.Close()
			var reported []ai.StreamStallEvent
			provider, err := opencompat.New(opencompat.Config{Name: "go-watch-fixture", DefaultModel: "go-model", Endpoint: server.URL,
				AllowAnonymous: true, Timeout: 3 * time.Second,
				StreamTimeouts: opencompat.StreamTimeouts{FirstContent: 100 * time.Millisecond, BetweenChunks: 100 * time.Millisecond},
				OnStreamStall:  func(event ai.StreamStallEvent) { reported = append(reported, event) }})
			if err != nil {
				t.Fatal(err)
			}
			message := "go-prompt"
			var done bool
			err = provider.Chat(t.Context(), ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: &message}}}, func(event ai.Event) error {
				done = done || event.Type == "done"
				return nil
			})
			if !errors.Is(err, ai.ErrStreamStalled) || done || attempts.Load() != 1 || len(reported) != 1 {
				t.Fatalf("a stalled request emitted success, retried, or lost telemetry: %v", err)
			}
			event := reported[0]
			if event.Phase != phase || event.StallMS != 100 || event.Attempt != 1 || event.WillRetry ||
				phase == ai.BeforeContent && (event.StreamedChars != 0 || event.KeepAlives == 0) ||
				phase == ai.AfterContent && event.StreamedChars != len("go-text") {
				t.Fatal("watchdog reported the wrong stall phase or stream counters")
			}
		})
	}
}
