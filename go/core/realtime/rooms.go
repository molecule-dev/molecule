package realtime

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"
)

var (
	ErrInvalid       = errors.New("realtime: invalid event or room")
	ErrClosed        = errors.New("realtime: provider is closed")
	ErrUnknownClient = errors.New("realtime: unknown client")
	ErrUnknownRoom   = errors.New("realtime: unknown room")
	ErrDenied        = errors.New("realtime: room access denied")
	ErrCapacity      = errors.New("realtime: provider capacity reached")
	ErrBackpressure  = errors.New("realtime: client delivery queue is full")
)

const (
	JoinEvent     = "molecule:join"
	LeaveEvent    = "molecule:leave"
	JoinedEvent   = "molecule:joined"
	DeniedEvent   = "molecule:join-denied"
	LeftEvent     = "molecule:left"
	RoomSendEvent = "molecule:room-send"
	PresenceEvent = "molecule:presence"
	MaxFrameBytes = 1 << 20
)

type Room struct {
	ID       string         `json:"id"`
	Name     string         `json:"name"`
	Clients  []string       `json:"clients"`
	Metadata map[string]any `json:"metadata,omitempty"`
}

type RoomOptions struct {
	MaxClients int
	Persistent bool
	Metadata   map[string]any
}

type Presence struct {
	ClientID string         `json:"clientId"`
	JoinedAt time.Time      `json:"joinedAt"`
	Metadata map[string]any `json:"metadata,omitempty"`
}

type JoinRequest struct {
	ClientID string
	// Subject is assigned by the server's transport authentication hook.
	Subject string
	Room    string
	Auth    map[string]string
	Headers http.Header
}

type JoinGuard func(context.Context, JoinRequest) (bool, error)

// RoomJoinGuardProvider protects a room namespace without changing the join
// policy for other rooms. A matching join must pass global and namespace guards.
type RoomJoinGuardProvider interface {
	OnRoomJoinRequest(prefix string, guard JoinGuard)
}
type MessageHandler func(ctx context.Context, room, clientID, event string, payload json.RawMessage)
type ConnectionHandler func(clientID string)
type DisconnectionHandler func(clientID, reason string)

type Provider interface {
	Publisher
	CreateRoom(context.Context, string, RoomOptions) (Room, error)
	JoinRoom(context.Context, string, string) error
	LeaveRoom(context.Context, string, string) error
	SendTo(context.Context, string, string, any) error
	OnMessage(MessageHandler)
	OnConnection(ConnectionHandler)
	OnDisconnection(DisconnectionHandler)
	OnJoinRequest(JoinGuard)
	Presence(string) []Presence
	Rooms() []Room
	Close() error
}

// HTTPAttacher connects a realtime provider to a shared server before it listens.
type HTTPAttacher interface {
	AttachHTTPServer(context.Context, *http.Server) error
}

type Frame struct {
	Event string          `json:"event"`
	Data  json.RawMessage `json:"data"`
	Room  string          `json:"room,omitempty"`
}
