package realtimerooms_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/realtime/ws"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/utilities/realtimerooms"
)

type publisherOnly struct{ realtime.Publisher }

type isolatedPublisher struct{}

func (isolatedPublisher) Broadcast(context.Context, string, string, any) error { return nil }

type membershipReadContext struct{}

type pausedMembershipStore struct {
	database.TransactionalDataStore
	checked chan struct{}
	resume  chan struct{}
	paused  atomic.Bool
}

func (s *pausedMembershipStore) FindOne(ctx context.Context, table string, conditions []database.Condition) (database.Record, error) {
	row, err := s.TransactionalDataStore.FindOne(ctx, table, conditions)
	if err == nil && table == realtimerooms.MembersTable && ctx.Value(membershipReadContext{}) == true && s.paused.CompareAndSwap(false, true) {
		close(s.checked)
		select {
		case <-s.resume:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return row, err
}

func TestRealtimeRoomsLiveSQLite(t *testing.T) {
	pool, err := sqlite.OpenConfig(t.Context(), sqlite.Config{Path: filepath.Join(t.TempDir(), "go-realtime-rooms.sqlite")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	verifyRooms(t, pool, pool.DataStore())
}

func TestRealtimeRoomsLivePostgreSQL(t *testing.T) {
	pool, err := postgresql.OpenConfig(t.Context(), postgresql.Config{URL: dbtest.PostgreSQLURL(t)})
	if err != nil {
		t.Fatal("could not open isolated PostgreSQL rooms database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	verifyRooms(t, pool, pool.DataStore())
}

func verifyRooms(t *testing.T, pool database.Pool, input database.DataStore) {
	t.Helper()
	ctx := t.Context()
	store, ok := input.(database.TransactionalDataStore)
	if !ok {
		t.Fatal("database bond did not expose a transactional store")
	}
	if err := realtimerooms.EnsureSchema(ctx, pool); err != nil {
		t.Fatal(err)
	}
	verifyStaleSubscription(t, store)
	const roomID, owner, code = "go-shared-room", "go-room-host", "go-join-fixture"
	provider, err := ws.New(ws.Config{Authenticate: func(r *http.Request) (string, bool) {
		fixtureUser := r.Header.Get("X-Go-Fixture-User")
		return fixtureUser, strings.HasPrefix(fixtureUser, "go-")
	}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = provider.Close() })
	clock := time.Date(2026, time.December, 8, 2, 24, 34, 0, time.UTC)
	var elapsed atomic.Int64
	settings := realtimerooms.Options{Store: store, Realtime: provider, Clock: func() time.Time { return clock.Add(time.Duration(elapsed.Load())) }}
	service, err := realtimerooms.New(settings)
	if err != nil {
		t.Fatal(err)
	}
	settings.Realtime = publisherOnly{provider}
	parallelService, err := realtimerooms.New(settings)
	if err != nil {
		t.Fatal(err)
	}
	capacity := 2
	room, err := service.Create(ctx, realtimerooms.CreateOptions{ID: roomID, Kind: "go-quiz", OwnerID: owner, JoinCode: code, Capacity: &capacity})
	if err != nil || room.ID != roomID || room.IsPublic || room.Capacity == nil || *room.Capacity != 2 {
		t.Fatalf("private room creation failed, %v", err)
	}
	record, err := store.FindByID(ctx, realtimerooms.RoomsTable, roomID)
	if err != nil || record == nil || record["join_code"] == code || record["join_code"] == nil {
		t.Fatal("room join credential was not stored as a verifier")
	}
	var invalidCode *realtimerooms.InvalidJoinCodeError
	if _, err := service.Join(ctx, roomID, "go-wrong-joiner", "go-wrong-code"); !errors.Is(err, realtimerooms.ErrJoinCode) ||
		!errors.As(err, &invalidCode) || invalidCode.RoomID != roomID || strings.Contains(err.Error(), "go-wrong-code") {
		t.Fatalf("join with invalid code = %v", err)
	}
	var denied *realtimerooms.UnauthorizedRoomActionError
	if _, err := service.ListMembers(ctx, roomID, "go-wrong-joiner"); !errors.Is(err, realtimerooms.ErrForbidden) ||
		!errors.As(err, &denied) || denied.RoomID != roomID || denied.UserID != "go-wrong-joiner" || denied.RequiredRole != realtimerooms.Guest {
		t.Fatalf("nonmember list = %v", err)
	}
	elapsed.Store(int64(time.Second))
	var joins sync.WaitGroup
	names := make(chan string, 6)
	for i := range 6 {
		joins.Go(func() {
			user := fmt.Sprintf("go-guest-%d", i)
			runtime := service
			if i%2 == 0 {
				runtime = parallelService
			}
			member, err := runtime.Join(ctx, roomID, user, code)
			if err == nil {
				if member.Role != realtimerooms.Guest || member.UserID != user {
					t.Error("accepted room join did not create a guest")
				}
				names <- user
			} else {
				var full *realtimerooms.RoomCapacityExceededError
				if !errors.Is(err, realtimerooms.ErrCapacity) || !errors.As(err, &full) || full.RoomID != roomID || full.Capacity != capacity {
					t.Errorf("join returned an unexpected capacity error: %v", err)
				}
			}
		})
	}
	joins.Wait()
	close(names)
	if len(names) != 1 {
		t.Fatalf("%d guests passed a two-person room's limit", len(names))
	}
	guest := <-names
	member, err := service.Join(ctx, roomID, guest, code)
	if err != nil || member.UserID != guest {
		t.Fatalf("idempotent member rejoin = %v", err)
	}
	members, err := service.ListMembers(ctx, roomID, guest)
	if err != nil || len(members) != 2 || members[0].UserID != owner || members[1].UserID != guest {
		t.Fatalf("room membership ordering failed, %v", err)
	}
	if err := service.Close(ctx, roomID, guest); !errors.Is(err, realtimerooms.ErrForbidden) ||
		!errors.As(err, &denied) || denied.RoomID != roomID || denied.UserID != guest || denied.RequiredRole != realtimerooms.Host {
		t.Fatalf("guest close = %v", err)
	}
	if _, err := service.Broadcast(ctx, roomID, guest, realtimerooms.BroadcastOptions{Kind: "go-forged"}); !errors.Is(err, realtimerooms.ErrForbidden) {
		t.Fatalf("guest broadcast = %v", err)
	}
	server := httptest.NewServer(provider)
	t.Cleanup(server.Close)
	dial := func(subject string) *websocket.Conn {
		t.Helper()
		conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/ws?userId="+owner, &websocket.DialOptions{
			HTTPHeader: http.Header{"X-Go-Fixture-User": {subject}},
		})
		if err != nil {
			t.Fatal("could not connect isolated room WebSocket")
		}
		t.Cleanup(func() { _ = conn.CloseNow() })
		return conn
	}
	join := func(conn *websocket.Conn) {
		t.Helper()
		input, _ := json.Marshal(realtime.Frame{Event: realtime.JoinEvent, Data: json.RawMessage(`{"room":"` + realtimerooms.ChannelFor(roomID) + `"}`)})
		if err := conn.Write(ctx, websocket.MessageText, input); err != nil {
			t.Fatal("could not send room join fixture")
		}
	}
	awaitFrame := func(conn *websocket.Conn, event string) realtime.Frame {
		t.Helper()
		wait, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		for {
			_, input, err := conn.Read(wait)
			if err != nil {
				t.Fatalf("missing room event %s, %v", event, err)
			}
			var frame realtime.Frame
			if json.Unmarshal(input, &frame) == nil && frame.Event == event {
				return frame
			}
		}
	}
	outsider := dial("go-unauthorized-socket")
	join(outsider)
	awaitFrame(outsider, realtime.DeniedEvent)
	guestSocket := dial(guest)
	join(guestSocket)
	awaitFrame(guestSocket, realtime.JoinedEvent)
	var callbacks atomic.Int32
	unsubscribe, err := service.Subscribe(ctx, roomID, guest, func(_ context.Context, event realtimerooms.Event) {
		if event.Kind == "go-announce" && string(event.Payload) == `{"value":1}` {
			callbacks.Add(1)
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(unsubscribe)
	event, err := service.Broadcast(ctx, roomID, owner, realtimerooms.BroadcastOptions{Kind: "go-announce", Payload: map[string]int{"value": 1}})
	if err != nil || event.RoomID != roomID || callbacks.Load() != 1 {
		t.Fatalf("authorized room publication failed, %v", err)
	}
	frame := awaitFrame(guestSocket, "go-announce")
	var message struct {
		RoomID  string          `json:"roomId"`
		Payload json.RawMessage `json:"payload"`
		SentAt  string          `json:"sentAt"`
	}
	if json.Unmarshal(frame.Data, &message) != nil || message.RoomID != roomID || string(message.Payload) != `{"value":1}` || message.SentAt != "2026-12-08T02:24:35.000Z" {
		t.Fatal("live WebSocket event did not match the room envelope")
	}
	if err := service.Kick(ctx, roomID, owner, guest); err != nil {
		t.Fatal(err)
	}
	awaitFrame(guestSocket, realtime.LeftEvent)
	join(guestSocket)
	awaitFrame(guestSocket, realtime.DeniedEvent)
	if _, err := service.Broadcast(ctx, roomID, owner, realtimerooms.BroadcastOptions{Kind: "go-announce", Payload: map[string]int{"value": 1}}); err != nil {
		t.Fatalf("an authorized publication with no transport subscribers failed: %v", err)
	}
	if callbacks.Load() != 1 {
		t.Fatal("removed member subscription was still active")
	}
	if _, err := service.Join(ctx, roomID, guest, code); err != nil {
		t.Fatal("guest could not renew membership after joining again")
	}
	join(guestSocket)
	awaitFrame(guestSocket, realtime.JoinedEvent)
	hostSocket := dial(owner)
	join(hostSocket)
	awaitFrame(hostSocket, realtime.JoinedEvent)
	if err := parallelService.Kick(ctx, roomID, owner, guest); err != nil {
		t.Fatal("second service could not revoke the shared membership")
	}
	if _, err := service.Broadcast(ctx, roomID, owner, realtimerooms.BroadcastOptions{Kind: "go-cross-instance"}); err != nil {
		t.Fatal("host could not broadcast after another service changed room membership")
	}
	awaitFrame(hostSocket, "go-cross-instance")
	quiet, finish := context.WithTimeout(ctx, 200*time.Millisecond)
	defer finish()
	for {
		_, input, err := guestSocket.Read(quiet)
		if err != nil {
			if !errors.Is(quiet.Err(), context.DeadlineExceeded) {
				t.Fatal("guest socket ended before the scoped broadcast check")
			}
			break
		}
		var frame realtime.Frame
		if json.Unmarshal(input, &frame) == nil && frame.Event == "go-cross-instance" {
			t.Fatal("a revoked membership received a broadcast on a stale transport room")
		}
	}
	if err := service.Leave(ctx, roomID, owner); !errors.Is(err, realtimerooms.ErrHostMember) {
		t.Fatalf("host abandoned room without closing it, %v", err)
	}
	if err := service.Close(ctx, roomID, owner); err != nil {
		t.Fatal(err)
	}
	var missing *realtimerooms.RoomNotFoundError
	if _, err := service.Join(ctx, roomID, guest, code); !errors.Is(err, realtimerooms.ErrNotFound) ||
		!errors.As(err, &missing) || missing.RoomID != roomID {
		t.Fatalf("closed room still joinable, %v", err)
	}
}

func verifyStaleSubscription(t *testing.T, store database.TransactionalDataStore) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	gated := &pausedMembershipStore{TransactionalDataStore: store, checked: make(chan struct{}), resume: make(chan struct{})}
	rooms, err := realtimerooms.New(realtimerooms.Options{Store: gated, Realtime: isolatedPublisher{}})
	if err != nil {
		t.Fatal(err)
	}
	const roomID, owner, guest = "go-stale-subscription", "go-stale-owner", "go-stale-guest"
	if _, err := rooms.Create(ctx, realtimerooms.CreateOptions{ID: roomID, Kind: "go-subscription", OwnerID: owner}); err != nil {
		t.Fatal(err)
	}
	if _, err := rooms.Join(ctx, roomID, guest, ""); err != nil {
		t.Fatal(err)
	}
	var callbacks atomic.Int32
	result := make(chan error, 1)
	go func() {
		_, err := rooms.Subscribe(context.WithValue(ctx, membershipReadContext{}, true), roomID, guest,
			func(context.Context, realtimerooms.Event) { callbacks.Add(1) })
		result <- err
	}()
	select {
	case <-gated.checked:
	case <-ctx.Done():
		t.Fatal("the subscription never reached its membership check")
	}
	if err := rooms.Kick(ctx, roomID, owner, guest); err != nil {
		t.Fatal(err)
	}
	close(gated.resume)
	select {
	case err := <-result:
		if !errors.Is(err, realtimerooms.ErrForbidden) {
			t.Fatalf("a revoked membership admitted a stale subscriber: %v", err)
		}
	case <-ctx.Done():
		t.Fatal("the stale subscription did not settle")
	}
	if _, err := rooms.Join(ctx, roomID, guest, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := rooms.Broadcast(ctx, roomID, owner, realtimerooms.BroadcastOptions{Kind: "go-after-rejoin"}); err != nil {
		t.Fatal(err)
	}
	if callbacks.Load() != 0 {
		t.Fatal("rejoining revived a stale subscription")
	}
}
