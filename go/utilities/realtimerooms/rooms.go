// Package realtimerooms persists authorized realtime room membership.
package realtimerooms

import (
	"context"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const RoomsTable = "realtime_rooms"
const MembersTable = "realtime_room_members"
const channelPrefix = "realtime-rooms:"

var (
	ErrNotFound   = errors.New("realtime rooms: room not found")
	ErrCapacity   = errors.New("realtime rooms: room is at capacity")
	ErrJoinCode   = errors.New("realtime rooms: invalid join code")
	ErrForbidden  = errors.New("realtime rooms: action is not authorized")
	ErrInvalid    = errors.New("realtime rooms: invalid room or member")
	ErrHostMember = errors.New("realtime rooms: the host must close the room")
)

type Role string

const (
	Host  Role = "host"
	Guest Role = "guest"
)

type Room struct {
	ID        string    `json:"id"`
	Kind      string    `json:"kind"`
	OwnerID   string    `json:"ownerId"`
	Capacity  *int      `json:"capacity,omitempty"`
	IsPublic  bool      `json:"isPublic"`
	CreatedAt time.Time `json:"createdAt"`
}

type Member struct {
	RoomID   string    `json:"roomId"`
	UserID   string    `json:"userId"`
	Role     Role      `json:"role"`
	JoinedAt time.Time `json:"joinedAt"`
}

type CreateOptions struct {
	ID, Kind, OwnerID, JoinCode string
	Capacity                    *int
	IsPublic                    *bool
}

type roomTransport interface {
	realtime.Publisher
	OnMessage(realtime.MessageHandler)
	OnJoinRequest(realtime.JoinGuard)
	ClientSubject(string) string
	RevokeRoomSubject(string, string)
	RemoveTransportRoom(string)
}

type Options struct {
	Store             database.TransactionalDataStore
	Realtime          realtime.Publisher
	Clock             func() time.Time
	AllowGuestPublish bool
}

type Service struct {
	store       database.TransactionalDataStore
	publisher   realtime.Publisher
	transport   roomTransport
	clock       func() time.Time
	minimumRole Role
	mu          sync.Mutex
	handlers    map[string]map[*subscription]struct{}
	count       int
	revocations uint64
}

func New(options Options) (*Service, error) {
	if options.Store == nil || options.Realtime == nil {
		return nil, errors.New("realtime rooms: a transactional store and realtime publisher are required")
	}
	if options.Clock == nil {
		options.Clock = time.Now
	}
	role := Host
	if options.AllowGuestPublish {
		role = Guest
	}
	s := &Service{store: options.Store, publisher: options.Realtime, clock: options.Clock, minimumRole: role,
		handlers: make(map[string]map[*subscription]struct{})}
	if transport, ok := options.Realtime.(roomTransport); ok {
		s.transport = transport
		transport.OnJoinRequest(s.AuthorizeJoin)
		transport.OnMessage(s.receive)
	}
	return s, nil
}

// EnsureSchema installs the portable room and membership tables.
func EnsureSchema(ctx context.Context, pool database.Pool) error {
	for _, statement := range []string{
		`CREATE TABLE IF NOT EXISTS "realtime_rooms" (
"id" VARCHAR(64) PRIMARY KEY, "kind" VARCHAR(64) NOT NULL, "owner_id" VARCHAR(64) NOT NULL,
"capacity" INTEGER CHECK ("capacity" IS NULL OR "capacity" >= 1), "join_code" VARCHAR(64),
"is_public" BOOLEAN NOT NULL DEFAULT TRUE, "created_at" VARCHAR(40) NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS "realtime_room_members" (
"room_id" VARCHAR(64) NOT NULL REFERENCES "realtime_rooms" ("id") ON DELETE CASCADE,
"user_id" VARCHAR(64) NOT NULL, "role" VARCHAR(16) NOT NULL CHECK ("role" IN ('host', 'guest')),
"joined_at" VARCHAR(40) NOT NULL, PRIMARY KEY ("room_id", "user_id"))`,
	} {
		if _, err := pool.Exec(ctx, statement); err != nil {
			return err
		}
	}
	return nil
}

func ChannelFor(id string) string { return channelPrefix + id }

func (s *Service) Create(ctx context.Context, input CreateOptions) (Room, error) {
	if !validID(input.OwnerID) || !validTerm(input.Kind) || len(input.JoinCode) > 64 ||
		(input.Capacity != nil && (*input.Capacity < 1 || *input.Capacity > 100000)) {
		return Room{}, ErrInvalid
	}
	id := input.ID
	if id == "" {
		id = uuid.New()
	}
	if !validID(id) {
		return Room{}, ErrInvalid
	}
	var hash any
	if input.JoinCode != "" {
		value, err := hashCode(ctx, input.JoinCode)
		if err != nil {
			return Room{}, err
		}
		hash = value
	}
	var capacity any
	var roomCapacity *int
	if input.Capacity != nil {
		value := *input.Capacity
		capacity, roomCapacity = value, &value
	}
	public := input.JoinCode == "" && (input.IsPublic == nil || *input.IsPublic)
	now := stamp(s.clock())
	room := Room{ID: id, Kind: input.Kind, OwnerID: input.OwnerID, Capacity: roomCapacity, IsPublic: public, CreatedAt: now}
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if _, err := tx.Create(ctx, RoomsTable, database.Record{
			"id": id, "kind": input.Kind, "owner_id": input.OwnerID, "capacity": capacity, "join_code": hash, "is_public": public, "created_at": timeString(now),
		}); err != nil {
			return err
		}
		_, err := tx.Create(ctx, MembersTable, memberRecord(Member{RoomID: id, UserID: input.OwnerID, Role: Host, JoinedAt: now}))
		return err
	})
	if err != nil {
		return Room{}, err
	}
	return room, nil
}

func (s *Service) Join(ctx context.Context, roomID, actor, code string) (Member, error) {
	if !validID(roomID) || !validID(actor) || len(code) > 64 {
		return Member{}, ErrInvalid
	}
	initial, err := s.store.FindByID(ctx, RoomsTable, roomID)
	if err != nil {
		return Member{}, err
	}
	if initial == nil {
		return Member{}, &RoomNotFoundError{RoomID: roomID}
	}
	persistedCode := resourcewire.ID(initial["join_code"])
	if persistedCode != "" {
		valid, err := verifyCode(ctx, persistedCode, code)
		if err != nil {
			return Member{}, err
		}
		if !valid {
			return Member{}, &InvalidJoinCodeError{RoomID: roomID}
		}
	}
	var result Member
	err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		room, err := lockRoom(ctx, tx, roomID)
		if err != nil {
			return err
		}
		if resourcewire.ID(room["join_code"]) != persistedCode {
			return &InvalidJoinCodeError{RoomID: roomID}
		}
		current, err := tx.FindOne(ctx, MembersTable, memberWhere(roomID, actor))
		if err != nil {
			return err
		}
		if current != nil {
			result = decodeMember(current)
			return nil
		}
		if !readBool(room["is_public"]) && persistedCode == "" {
			return &UnauthorizedRoomActionError{RoomID: roomID, UserID: actor, RequiredRole: Guest}
		}
		if capacity := readCapacity(room["capacity"]); capacity > 0 {
			count, err := tx.Count(ctx, MembersTable, []database.Condition{equal("room_id", roomID)})
			if err != nil {
				return err
			}
			if count >= int64(capacity) {
				return &RoomCapacityExceededError{RoomID: roomID, Capacity: capacity}
			}
		}
		result = Member{RoomID: roomID, UserID: actor, Role: Guest, JoinedAt: stamp(s.clock())}
		_, err = tx.Create(ctx, MembersTable, memberRecord(result))
		return err
	})
	if err != nil {
		return Member{}, err
	}
	return result, nil
}

func (s *Service) Close(ctx context.Context, roomID, actor string) error {
	if !validID(roomID) || !validID(actor) {
		return ErrInvalid
	}
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if _, err := lockRoom(ctx, tx, roomID); err != nil {
			return err
		}
		if _, err := assertCanAct(ctx, tx, roomID, actor, Host); err != nil {
			return err
		}
		if _, err := tx.DeleteMany(ctx, MembersTable, []database.Condition{equal("room_id", roomID)}); err != nil {
			return err
		}
		_, err := tx.DeleteByID(ctx, RoomsTable, roomID)
		return err
	})
	if err == nil {
		if s.transport != nil {
			s.transport.RemoveTransportRoom(ChannelFor(roomID))
		}
		s.detach(roomID, "")
	}
	return err
}

func (s *Service) Leave(ctx context.Context, roomID, actor string) error {
	return s.remove(ctx, roomID, actor, actor, false)
}

func (s *Service) Kick(ctx context.Context, roomID, actor, member string) error {
	return s.remove(ctx, roomID, actor, member, true)
}

func (s *Service) remove(ctx context.Context, roomID, actor, member string, requireHost bool) error {
	if !validID(roomID) || !validID(actor) || !validID(member) {
		return ErrInvalid
	}
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		room, err := lockRoom(ctx, tx, roomID)
		if errors.Is(err, ErrNotFound) && !requireHost {
			return nil
		}
		if err != nil {
			return err
		}
		if requireHost {
			if _, err := assertCanAct(ctx, tx, roomID, actor, Host); err != nil {
				return err
			}
		}
		if resourcewire.ID(room["owner_id"]) == member {
			return ErrHostMember
		}
		_, err = tx.DeleteMany(ctx, MembersTable, memberWhere(roomID, member))
		return err
	})
	if err == nil {
		if s.transport != nil {
			s.transport.RevokeRoomSubject(ChannelFor(roomID), member)
		}
		s.detach(roomID, member)
	}
	return err
}

func (s *Service) ListMembers(ctx context.Context, roomID, actor string) ([]Member, error) {
	return s.listMembers(ctx, roomID, actor, Guest)
}

func (s *Service) listMembers(ctx context.Context, roomID, actor string, minimum Role) ([]Member, error) {
	if !validID(roomID) || !validID(actor) {
		return nil, &UnauthorizedRoomActionError{RoomID: roomID, UserID: actor, RequiredRole: minimum}
	}
	var members []Member
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if _, err := lockRoom(ctx, tx, roomID); err != nil {
			return err
		}
		if _, err := assertCanAct(ctx, tx, roomID, actor, minimum); err != nil {
			return err
		}
		rows, err := tx.FindMany(ctx, MembersTable, database.FindOptions{Where: []database.Condition{equal("room_id", roomID)},
			Order: []database.Order{{Field: "joined_at", Chronological: true}, {Field: "user_id"}}})
		if err != nil {
			return err
		}
		members = make([]Member, 0, len(rows))
		for _, row := range rows {
			members = append(members, decodeMember(row))
		}
		return nil
	})
	return members, err
}

func (s *Service) AssertCanAct(ctx context.Context, roomID, actor string, minimum Role) (Member, error) {
	return assertCanAct(ctx, s.store, roomID, actor, minimum)
}

func assertCanAct(ctx context.Context, store database.DataStore, roomID, actor string, minimum Role) (Member, error) {
	if !validID(roomID) || !validID(actor) || (minimum != "" && minimum != Host && minimum != Guest) {
		return Member{}, &UnauthorizedRoomActionError{RoomID: roomID, UserID: actor, RequiredRole: minimum}
	}
	row, err := store.FindOne(ctx, MembersTable, memberWhere(roomID, actor))
	if err != nil {
		return Member{}, err
	}
	member := decodeMember(row)
	if member.Role != Host && member.Role != Guest || minimum == Host && member.Role != Host {
		return Member{}, &UnauthorizedRoomActionError{RoomID: roomID, UserID: actor, RequiredRole: minimum}
	}
	return member, nil
}

func lockRoom(ctx context.Context, tx database.DataStore, id string) (database.Record, error) {
	if _, err := tx.UpdateMany(ctx, RoomsTable, []database.Condition{equal("id", id)}, database.Record{"id": id}); err != nil {
		return nil, err
	}
	room, err := tx.FindByID(ctx, RoomsTable, id)
	if err != nil {
		return nil, err
	}
	if room == nil {
		return nil, &RoomNotFoundError{RoomID: id}
	}
	return room, nil
}

func equal(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func memberWhere(roomID, userID string) []database.Condition {
	return []database.Condition{equal("room_id", roomID), equal("user_id", userID)}
}

func memberRecord(member Member) database.Record {
	return database.Record{"room_id": member.RoomID, "user_id": member.UserID, "role": string(member.Role), "joined_at": timeString(member.JoinedAt)}
}

func decodeMember(row database.Record) Member {
	joined, _ := time.Parse(time.RFC3339Nano, resourcewire.Time(row["joined_at"]))
	return Member{RoomID: resourcewire.ID(row["room_id"]), UserID: resourcewire.ID(row["user_id"]), Role: Role(resourcewire.ID(row["role"])), JoinedAt: joined}
}

func validID(value string) bool {
	return value != "" && len(value) <= 64 && strings.IndexFunc(value, func(ch rune) bool {
		return !(ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' || ch == '-' || ch == '_')
	}) < 0
}

func validTerm(value string) bool {
	return len(value) <= 64 && strings.TrimSpace(value) != "" && !strings.ContainsAny(value, "\r\n\x00")
}

func stamp(value time.Time) time.Time { return value.UTC().Truncate(time.Millisecond) }

func timeString(value time.Time) string { return value.UTC().Format("2006-01-02T15:04:05.000Z") }

func readCapacity(value any) int {
	switch value := value.(type) {
	case int64:
		return int(value)
	case int32:
		return int(value)
	case int:
		return value
	default:
		return 0
	}
}

func readBool(value any) bool {
	if flag, ok := value.(bool); ok {
		return flag
	}
	return readCapacity(value) != 0
}
