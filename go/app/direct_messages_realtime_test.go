package app

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/realtime/sse"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/message"
)

func TestDirectMessagesRealtimeDelivery(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgresql"} {
		t.Run(driver, func(t *testing.T) {
			var pool database.Pool
			var err error
			switch driver {
			case "sqlite":
				pool, err = sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-direct-realtime.sqlite"))
			case "postgresql":
				pool, err = postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
			}
			if err != nil {
				t.Fatal("could not open an isolated message delivery database")
			}
			testDirectMessagesRealtime(t, pool)
		})
	}
}

func testDirectMessagesRealtime(t *testing.T, pool database.Pool) {
	const threads = "/api/message-threads"
	var runtime *Application
	transport, err := sse.New(sse.Config{Authenticate: func(r *http.Request) (string, bool) {
		subject, ok := runtime.AuthenticateAccount(r)
		return subject.UserID, ok
	}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = transport.Close() })
	fixture := newResourceFixture(t, Config{Database: pool, Realtime: transport, Resources: []Resource{ResourceUser, ResourceMessage}})
	runtime = fixture.runtime
	senderToken, sender := fixture.signup("go-sse-message-sender")
	recipientToken, recipient := fixture.signup("go-sse-message-recipient")
	outsiderToken, _ := fixture.signup("go-sse-message-outsider")
	payload, err := json.Marshal(map[string]string{"participantId": recipient})
	if err != nil {
		t.Fatal(err)
	}
	var thread message.Thread
	if err := json.Unmarshal(fixture.call(http.StatusCreated, http.MethodPost, threads, senderToken, string(payload)).Body.Bytes(), &thread); err != nil || thread.ID == "" {
		t.Fatal("could not create the participants' conversation")
	}
	server := httptest.NewServer(transport)
	t.Cleanup(server.Close)
	room := message.Room(thread.ID)
	startStream := func(room, token string, cookie bool, expectedStatus int) *bufio.Scanner {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		t.Cleanup(cancel)
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/sse?room="+url.QueryEscape(room), nil)
		if err != nil {
			t.Fatal(err)
		}
		if cookie {
			request.AddCookie(&http.Cookie{Name: runtime.sessions.cookieName("token"), Value: token})
		} else {
			request.Header.Set("Authorization", "Bearer "+token)
		}
		response, err := server.Client().Do(request)
		if err != nil {
			t.Fatal("could not open an authenticated event stream")
		}
		t.Cleanup(func() { _ = response.Body.Close() })
		if response.StatusCode != expectedStatus {
			t.Fatalf("expected stream status %d, got %d", expectedStatus, response.StatusCode)
		}
		return bufio.NewScanner(response.Body)
	}
	nextEvent := func(stream *bufio.Scanner, event string) string {
		t.Helper()
		for stream.Scan() {
			if stream.Text() == "event: "+event && stream.Scan() {
				if data, ok := strings.CutPrefix(stream.Text(), "data: "); ok {
					return data
				}
			}
		}
		t.Fatalf("the event stream did not deliver %q", event)
		return ""
	}
	startStream(room, "go-invalid-token", false, http.StatusUnauthorized)
	nextEvent(startStream("go-unconfigured-room", recipientToken, true, http.StatusOK), realtime.DeniedEvent)
	receiverStream := startStream(room, recipientToken, true, http.StatusOK)
	nextEvent(receiverStream, realtime.JoinedEvent)
	outsiderStream := startStream(room, outsiderToken, false, http.StatusOK)
	nextEvent(outsiderStream, realtime.DeniedEvent)
	if len(transport.Presence(room)) != 1 {
		t.Fatal("a nonparticipant subscribed to the conversation")
	}
	senderStream := startStream(room, senderToken, false, http.StatusOK)
	nextEvent(senderStream, realtime.JoinedEvent)
	fixture.call(http.StatusCreated, http.MethodPost, threads+"/"+thread.ID+"/messages", senderToken, `{"body":"Go live delivery"}`)
	var delivered message.Message
	if err := json.Unmarshal([]byte(nextEvent(receiverStream, message.SentEvent)), &delivered); err != nil || delivered.ThreadID != thread.ID || delivered.SenderID != sender || delivered.Body != "Go live delivery" {
		t.Fatal("the participant did not receive the persisted sender-scoped message")
	}
	fixture.call(http.StatusNoContent, http.MethodPost, threads+"/"+thread.ID+"/read", recipientToken, "")
	var notice message.ReadNotice
	if err := json.Unmarshal([]byte(nextEvent(senderStream, message.ReadEvent)), &notice); err != nil || notice.ReaderID != recipient || notice.ThreadID != thread.ID {
		t.Fatal("the sender did not receive the participant-scoped read receipt")
	}
	fixture.call(http.StatusOK, http.MethodPost, "/api/users/logout", recipientToken, "")
	startStream(room, recipientToken, true, http.StatusUnauthorized)
}
