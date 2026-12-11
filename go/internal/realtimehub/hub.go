// Package realtimehub implements transport-neutral rooms and bounded delivery.
package realtimehub

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"maps"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type Config struct {
	MaxClients             int
	MaxRooms               int
	MaxRoomsPerClient      int
	QueueSize              int
	AllowUnrestrictedJoins bool
	RequireBroadcastRoom   bool
	Clock                  func() time.Time
}

type room struct {
	id, name   string
	metadata   map[string]any
	persistent bool
	protocol   bool
	capacity   int
	members    map[string]time.Time
}

type connection struct {
	auth    map[string]string
	headers http.Header
	subject string
	output  chan realtime.Frame
	rooms   map[string]bool
}

type roomGuard struct {
	prefix string
	allow  realtime.JoinGuard
}

type Hub struct {
	mu         sync.Mutex
	cfg        Config
	closed     bool
	accessRev  uint64
	clients    map[string]*connection
	rooms      map[string]*room
	guards     []realtime.JoinGuard
	roomGuards []roomGuard
	messages   []realtime.MessageHandler
	connect    []realtime.ConnectionHandler
	disconnect []realtime.DisconnectionHandler
}

var _ realtime.Provider = (*Hub)(nil)
var _ realtime.SubjectPublisher = (*Hub)(nil)
var _ realtime.RoomJoinGuardProvider = (*Hub)(nil)

func New(cfg Config) (*Hub, error) {
	if cfg.MaxClients < 0 || cfg.MaxRooms < 0 || cfg.MaxRoomsPerClient < 0 || cfg.QueueSize < 0 || cfg.QueueSize > 4096 {
		return nil, realtime.ErrInvalid
	}
	if cfg.MaxClients == 0 {
		cfg.MaxClients = 4096
	}
	if cfg.MaxRooms == 0 {
		cfg.MaxRooms = 4096
	}
	if cfg.MaxRoomsPerClient == 0 {
		cfg.MaxRoomsPerClient = 64
	}
	if cfg.QueueSize == 0 {
		cfg.QueueSize = 128
	}
	if cfg.Clock == nil {
		cfg.Clock = time.Now
	}
	return &Hub{cfg: cfg, clients: make(map[string]*connection), rooms: make(map[string]*room)}, nil
}

func (h *Hub) Connect(subject string, auth map[string]string, headers http.Header) (string, <-chan realtime.Frame, error) {
	id := uuid.New()
	output, err := h.ConnectWithID(id, subject, auth, headers)
	if err != nil {
		return "", nil, err
	}
	return id, output, nil
}

// ConnectWithID registers an ID assigned by a trusted server transport.
func (h *Hub) ConnectWithID(id, subject string, auth map[string]string, headers http.Header) (<-chan realtime.Frame, error) {
	if !ValidName(id) {
		return nil, realtime.ErrInvalid
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return nil, realtime.ErrClosed
	}
	if len(h.clients) >= h.cfg.MaxClients || h.clients[id] != nil {
		h.mu.Unlock()
		return nil, realtime.ErrCapacity
	}
	socket := &connection{auth: maps.Clone(auth), headers: headers.Clone(), subject: subject,
		output: make(chan realtime.Frame, h.cfg.QueueSize), rooms: make(map[string]bool)}
	h.clients[id] = socket
	callbacks := slices.Clone(h.connect)
	h.mu.Unlock()
	for _, callback := range callbacks {
		invoke(func() { callback(id) })
	}
	return socket.output, nil
}

func (h *Hub) MatchesSubject(id, subject string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	client := h.clients[id]
	return client != nil && client.subject == subject
}

// MatchesHandshake verifies a follow-up HTTP request against the stream's
// subject and the credentials supplied when it connected.
func (h *Hub) MatchesHandshake(id, subject string, headers http.Header, token string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	client := h.clients[id]
	if client == nil || client.subject != subject {
		return false
	}
	if expected := client.headers.Get("Authorization"); expected != "" && !sameCredential(expected, headers.Get("Authorization")) {
		return false
	}
	if expected := strings.Join(client.headers.Values("Cookie"), "; "); expected != "" && !sameCredential(expected, strings.Join(headers.Values("Cookie"), "; ")) {
		return false
	}
	return client.auth["token"] == "" || sameCredential(client.auth["token"], token)
}

func sameCredential(expected, actual string) bool {
	return subtle.ConstantTimeCompare([]byte(expected), []byte(actual)) == 1
}

func (h *Hub) ClientSubject(id string) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	if client := h.clients[id]; client != nil {
		return client.subject
	}
	return ""
}

func (h *Hub) RevokeRoomSubject(roomID, subject string) {
	if subject == "" {
		return
	}
	h.revokeRoom(roomID, subject)
}

func (h *Hub) RemoveTransportRoom(roomID string) { h.revokeRoom(roomID, "") }

func (h *Hub) revokeRoom(roomID, subject string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.accessRev++
	h.revokeLocked(roomID, subject)
}

func (h *Hub) revokeLocked(roomID, subject string) {
	entry := h.rooms[roomID]
	if entry == nil {
		return
	}
	ack, _ := encode(realtime.LeftEvent, map[string]string{"room": roomID})
	for id := range entry.members {
		client := h.clients[id]
		if client == nil || subject != "" && client.subject != subject {
			continue
		}
		if h.remove(roomID, id) && entry.protocol {
			_ = h.enqueue(id, ack)
		}
	}
	if subject == "" {
		delete(h.rooms, roomID)
	} else if entry.protocol {
		h.sendPresence(roomID)
	}
}

func (h *Hub) Disconnect(id, reason string) {
	h.mu.Lock()
	socket := h.clients[id]
	if socket == nil {
		h.mu.Unlock()
		return
	}
	delete(h.clients, id)
	close(socket.output)
	for roomID, protocol := range socket.rooms {
		h.remove(roomID, id)
		if protocol {
			h.sendPresence(roomID)
		}
	}
	callbacks := slices.Clone(h.disconnect)
	h.mu.Unlock()
	for _, callback := range callbacks {
		invoke(func() { callback(id, reason) })
	}
}

func (h *Hub) Close() error {
	h.mu.Lock()
	h.closed = true
	removed := make([]string, 0, len(h.clients))
	for id, client := range h.clients {
		close(client.output)
		removed = append(removed, id)
	}
	clear(h.clients)
	clear(h.rooms)
	callbacks := slices.Clone(h.disconnect)
	h.mu.Unlock()
	for _, id := range removed {
		for _, callback := range callbacks {
			invoke(func() { callback(id, "provider closed") })
		}
	}
	return nil
}

func (h *Hub) CreateRoom(ctx context.Context, name string, opts realtime.RoomOptions) (realtime.Room, error) {
	if err := ctx.Err(); err != nil {
		return realtime.Room{}, err
	}
	if !ValidName(name) || opts.MaxClients < 0 {
		return realtime.Room{}, realtime.ErrInvalid
	}
	metadata, err := cloneMetadata(opts.Metadata)
	if err != nil {
		return realtime.Room{}, err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return realtime.Room{}, realtime.ErrClosed
	}
	if len(h.rooms) >= h.cfg.MaxRooms {
		return realtime.Room{}, realtime.ErrCapacity
	}
	entry := &room{id: uuid.New(), name: name, metadata: metadata, persistent: opts.Persistent, capacity: opts.MaxClients, members: make(map[string]time.Time)}
	h.rooms[entry.id] = entry
	return snapshot(entry), nil
}

func (h *Hub) JoinRoom(ctx context.Context, roomID, clientID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.add(roomID, clientID, false)
}

func (h *Hub) LeaveRoom(ctx context.Context, roomID, clientID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return realtime.ErrClosed
	}
	if h.rooms[roomID] == nil {
		return realtime.ErrUnknownRoom
	}
	if socket := h.clients[clientID]; socket != nil {
		if protocol := socket.rooms[roomID]; h.remove(roomID, clientID) && protocol {
			h.sendPresence(roomID)
		}
	}
	return nil
}

func (h *Hub) add(roomID, clientID string, protocol bool) error {
	if h.closed {
		return realtime.ErrClosed
	}
	socket, entry := h.clients[clientID], h.rooms[roomID]
	if socket == nil {
		return realtime.ErrUnknownClient
	}
	if entry == nil {
		return realtime.ErrUnknownRoom
	}
	if _, present := entry.members[clientID]; present {
		return nil
	}
	if len(socket.rooms) >= h.cfg.MaxRoomsPerClient || entry.capacity > 0 && len(entry.members) >= entry.capacity {
		return realtime.ErrCapacity
	}
	entry.members[clientID] = h.cfg.Clock().UTC()
	socket.rooms[roomID] = protocol
	return nil
}

func (h *Hub) remove(roomID, clientID string) bool {
	entry := h.rooms[roomID]
	if entry == nil {
		return false
	}
	if _, present := entry.members[clientID]; !present {
		return false
	}
	delete(entry.members, clientID)
	if socket := h.clients[clientID]; socket != nil {
		delete(socket.rooms, roomID)
	}
	if len(entry.members) == 0 && !entry.persistent {
		delete(h.rooms, roomID)
	}
	return true
}

func (h *Hub) Broadcast(ctx context.Context, roomID, event string, payload any) error {
	return h.broadcast(ctx, roomID, event, payload, nil)
}

func (h *Hub) BroadcastToSubjects(ctx context.Context, roomID, event string, payload any, subjects []string) error {
	allowed := make(map[string]struct{}, len(subjects))
	for _, subject := range subjects {
		if subject != "" {
			allowed[subject] = struct{}{}
		}
	}
	return h.broadcast(ctx, roomID, event, payload, allowed)
}

func (h *Hub) broadcast(ctx context.Context, roomID, event string, payload any, allowed map[string]struct{}) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	frame, err := encode(event, payload)
	if err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return realtime.ErrClosed
	}
	entry := h.rooms[roomID]
	if entry == nil {
		if h.cfg.RequireBroadcastRoom && allowed == nil {
			return realtime.ErrUnknownRoom
		}
		return nil
	}
	var result error
	for id := range entry.members {
		if allowed != nil {
			client := h.clients[id]
			if client == nil {
				continue
			}
			if _, permitted := allowed[client.subject]; !permitted {
				continue
			}
		}
		if err := h.enqueue(id, frame); err != nil {
			result = realtime.ErrBackpressure
		}
	}
	return result
}

func (h *Hub) SendTo(ctx context.Context, clientID, event string, payload any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	frame, err := encode(event, payload)
	if err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.enqueue(clientID, frame)
}

func (h *Hub) enqueue(clientID string, frame realtime.Frame) error {
	socket := h.clients[clientID]
	if socket == nil {
		return realtime.ErrUnknownClient
	}
	select {
	case socket.output <- frame:
		return nil
	default:
		return realtime.ErrBackpressure
	}
}

func (h *Hub) Presence(roomID string) []realtime.Presence {
	presence, _ := h.LookupPresence(roomID)
	return presence
}

// LookupPresence distinguishes rooms with no members from unknown rooms.
func (h *Hub) LookupPresence(roomID string) ([]realtime.Presence, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	entry := h.rooms[roomID]
	result := []realtime.Presence{}
	if entry == nil {
		return result, realtime.ErrUnknownRoom
	}
	for _, id := range slices.Sorted(maps.Keys(entry.members)) {
		result = append(result, realtime.Presence{ClientID: id, JoinedAt: entry.members[id]})
	}
	return result, nil
}

func (h *Hub) Rooms() []realtime.Room {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]realtime.Room, 0, len(h.rooms))
	for _, id := range slices.Sorted(maps.Keys(h.rooms)) {
		out = append(out, snapshot(h.rooms[id]))
	}
	return out
}

func (h *Hub) OnMessage(handler realtime.MessageHandler) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if handler != nil {
		h.messages = append(h.messages, handler)
	}
}

func (h *Hub) OnConnection(handler realtime.ConnectionHandler) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if handler != nil {
		h.connect = append(h.connect, handler)
	}
}

func (h *Hub) OnDisconnection(handler realtime.DisconnectionHandler) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if handler != nil {
		h.disconnect = append(h.disconnect, handler)
	}
}

func (h *Hub) OnJoinRequest(guard realtime.JoinGuard) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if guard != nil {
		h.guards = append(h.guards, guard)
		h.accessRev++
	}
}

func (h *Hub) OnRoomJoinRequest(prefix string, guard realtime.JoinGuard) {
	if prefix == "" || guard == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.roomGuards = append(h.roomGuards, roomGuard{prefix: prefix, allow: guard})
	h.accessRev++
	for id, entry := range h.rooms {
		if entry.protocol && strings.HasPrefix(id, prefix) {
			h.revokeLocked(id, "")
		}
	}
}

func ValidName(value string) bool {
	return value != "" && len(value) <= 255 && !strings.ContainsAny(value, "\r\n\x00")
}

func encode(event string, payload any) (realtime.Frame, error) {
	if !ValidName(event) {
		return realtime.Frame{}, realtime.ErrInvalid
	}
	data, err := json.Marshal(payload)
	if err != nil || len(data) > realtime.MaxFrameBytes {
		return realtime.Frame{}, realtime.ErrInvalid
	}
	return realtime.Frame{Event: event, Data: data}, nil
}

func cloneMetadata(metadata map[string]any) (map[string]any, error) {
	if metadata == nil {
		return nil, nil
	}
	raw, err := json.Marshal(metadata)
	if err != nil || len(raw) > 16<<10 {
		return nil, realtime.ErrInvalid
	}
	var clone map[string]any
	if err := json.Unmarshal(raw, &clone); err != nil {
		return nil, realtime.ErrInvalid
	}
	return clone, nil
}

func snapshot(entry *room) realtime.Room {
	metadata, _ := cloneMetadata(entry.metadata)
	return realtime.Room{ID: entry.id, Name: entry.name, Clients: slices.Sorted(maps.Keys(entry.members)), Metadata: metadata}
}

func invoke(callback func()) {
	defer func() { _ = recover() }()
	callback()
}
