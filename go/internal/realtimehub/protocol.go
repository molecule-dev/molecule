package realtimehub

import (
	"context"
	"encoding/json"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/realtime"
)

type roomFrame struct {
	Room  string          `json:"room"`
	Event string          `json:"event"`
	Data  json.RawMessage `json:"data"`
}

// Dispatch handles a client frame. Reserved protocol frames are never passed
// to app handlers, including when a client nests a reserved event in a room send.
func (h *Hub) Dispatch(ctx context.Context, clientID string, frame realtime.Frame) (bool, error) {
	if len(frame.Data) > realtime.MaxFrameBytes {
		return false, realtime.ErrInvalid
	}
	if frame.Event == "" {
		frame.Event = "message"
	}
	if !ValidName(frame.Event) || frame.Room != "" && !ValidName(frame.Room) {
		return false, realtime.ErrInvalid
	}
	if !strings.HasPrefix(frame.Event, "molecule:") {
		return false, h.dispatch(ctx, clientID, frame, false)
	}
	var input roomFrame
	if json.Unmarshal(frame.Data, &input) != nil || !ValidName(input.Room) {
		if frame.Event == realtime.JoinEvent {
			_ = h.SendTo(ctx, clientID, realtime.DeniedEvent, map[string]string{"room": "", "reason": "invalid payload"})
		}
		return false, realtime.ErrInvalid
	}
	switch frame.Event {
	case realtime.JoinEvent:
		return true, h.ProtocolJoin(ctx, clientID, input.Room)
	case realtime.LeaveEvent:
		return true, h.protocolLeave(clientID, input.Room)
	case realtime.RoomSendEvent:
		if !ValidName(input.Event) || strings.HasPrefix(input.Event, "molecule:") {
			return false, realtime.ErrInvalid
		}
		return false, h.dispatch(ctx, clientID, realtime.Frame{Event: input.Event, Data: input.Data, Room: input.Room}, true)
	default:
		return false, realtime.ErrInvalid
	}
}

func (h *Hub) ProtocolJoin(ctx context.Context, clientID, name string) error {
	if !ValidName(name) {
		return realtime.ErrInvalid
	}
	h.mu.Lock()
	client := h.clients[clientID]
	if client == nil {
		h.mu.Unlock()
		return realtime.ErrUnknownClient
	}
	guards, accessRevision := slices.Clone(h.guards), h.accessRev
	for _, guard := range h.roomGuards {
		if strings.HasPrefix(name, guard.prefix) {
			guards = append(guards, guard.allow)
		}
	}
	h.mu.Unlock()

	allowed := len(guards) > 0 || h.cfg.AllowUnrestrictedJoins
	check, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	for _, guard := range guards {
		if !allow(check, guard, realtime.JoinRequest{ClientID: clientID, Subject: client.subject, Room: name, Auth: maps.Clone(client.auth), Headers: client.headers.Clone()}) {
			allowed = false
			break
		}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.clients[clientID] != client {
		return realtime.ErrUnknownClient
	}
	entry := h.rooms[name]
	if !allowed || check.Err() != nil || accessRevision != h.accessRev || entry != nil && !entry.protocol {
		return h.denyJoin(clientID, name, "not authorized")
	}
	if entry == nil {
		if len(h.rooms) >= h.cfg.MaxRooms {
			return h.denyJoin(clientID, name, "room capacity reached")
		}
		entry = &room{id: name, name: name, protocol: true, members: make(map[string]time.Time)}
		h.rooms[name] = entry
	}
	_, already := entry.members[clientID]
	if err := h.add(name, clientID, true); err != nil {
		if len(entry.members) == 0 {
			delete(h.rooms, name)
		}
		return h.denyJoin(clientID, name, "room capacity reached")
	}
	ack, _ := encode(realtime.JoinedEvent, map[string]string{"room": name})
	if err := h.enqueue(clientID, ack); err != nil {
		if !already {
			h.remove(name, clientID)
		}
		return err
	}
	if !already {
		h.sendPresence(name)
	}
	return nil
}

func (h *Hub) denyJoin(id, room, reason string) error {
	frame, _ := encode(realtime.DeniedEvent, map[string]string{"room": room, "reason": reason})
	return h.enqueue(id, frame)
}

func (h *Hub) protocolLeave(id, room string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	client := h.clients[id]
	if client == nil {
		return realtime.ErrUnknownClient
	}
	changed := client.rooms[room] && h.remove(room, id)
	ack, _ := encode(realtime.LeftEvent, map[string]string{"room": room})
	err := h.enqueue(id, ack)
	if changed {
		h.sendPresence(room)
	}
	return err
}

func (h *Hub) sendPresence(name string) {
	entry := h.rooms[name]
	if entry == nil {
		return
	}
	type participant struct {
		ClientID string `json:"clientId"`
	}
	ids := slices.Sorted(maps.Keys(entry.members))
	members := make([]participant, 0, len(ids))
	for _, id := range ids {
		members = append(members, participant{ClientID: id})
	}
	frame, err := encode(realtime.PresenceEvent, struct {
		Room     string        `json:"room"`
		Presence []participant `json:"presence"`
	}{Room: name, Presence: members})
	if err != nil {
		return
	}
	for id := range entry.members {
		_ = h.enqueue(id, frame)
	}
}

func (h *Hub) dispatch(ctx context.Context, clientID string, frame realtime.Frame, protocolOnly bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	h.mu.Lock()
	client := h.clients[clientID]
	if client == nil {
		h.mu.Unlock()
		return realtime.ErrUnknownClient
	}
	var rooms []string
	if frame.Room != "" {
		if protocol, joined := client.rooms[frame.Room]; joined && (!protocolOnly || protocol) {
			rooms = append(rooms, frame.Room)
		}
	} else {
		rooms = slices.Sorted(maps.Keys(client.rooms))
	}
	handlers := slices.Clone(h.messages)
	h.mu.Unlock()
	if protocolOnly && len(rooms) == 0 {
		return realtime.ErrDenied
	}
	for _, room := range rooms {
		for _, handler := range handlers {
			invoke(func() { handler(ctx, room, clientID, frame.Event, slices.Clone(frame.Data)) })
		}
	}
	return nil
}

func allow(ctx context.Context, guard realtime.JoinGuard, request realtime.JoinRequest) (allowed bool) {
	defer func() {
		if recover() != nil {
			allowed = false
		}
	}()
	ok, err := guard(ctx, request)
	return ok && err == nil
}
