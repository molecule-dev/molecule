package yjs

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	ygo "github.com/Deln0r/ygo"
	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/internal/realtimehub"
)

func (p *Provider) Broadcast(ctx context.Context, roomID, event string, data any) error {
	return p.apply(ctx, Message{RoomID: roomID, Event: event, Data: data}, false, nil)
}

// ApplyInbound accepts an update only from a current member authenticated by the transport.
func (p *Provider) ApplyInbound(ctx context.Context, message Message) error {
	return p.apply(ctx, message, true, nil)
}

func (p *Provider) apply(ctx context.Context, message Message, inbound bool, expected *roomState) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	value, err := messageData(message.Event, message.Data)
	if err != nil {
		return err
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return realtime.ErrClosed
	}
	state := p.rooms[message.RoomID]
	if state == nil || expected != nil && expected != state {
		p.mu.Unlock()
		return realtime.ErrUnknownRoom
	}
	if inbound && state.members[message.ClientID] == nil {
		p.mu.Unlock()
		return realtime.ErrDenied
	}
	if inbound && message.Event != UpdateEvent && message.Event != AwarenessEvent {
		handlers := slices.Clone(p.messages)
		p.mu.Unlock()
		for _, handler := range handlers {
			invoke(func() {
				handler(ctx, message.RoomID, message.ClientID, message.Event, bytes.Clone(value.(json.RawMessage)))
			})
		}
		return nil
	}
	batch := state.relay(message.ClientID, message.Event, value)
	if err := p.queueSpace(batch); err != nil {
		p.mu.Unlock()
		return err
	}
	switch message.Event {
	case UpdateEvent:
		err = p.applyDocument(state, value.([]byte), message.ClientID)
	case AwarenessEvent:
		err = state.applyAwareness(value.([]byte), message.ClientID)
	}
	if err == nil {
		err = p.enqueue(batch)
	}
	p.mu.Unlock()
	if err != nil {
		return err
	}
	return p.send(ctx, batch)
}

func (p *Provider) applyDocument(room *roomState, update []byte, client string) error {
	digest := sha256.Sum256(update)
	if _, present := room.digests[digest]; present {
		return nil
	}
	if len(room.digests) >= 8192 || len(update) > maxDocumentBytes-room.stateBytes || len(update) > maxProviderBytes-p.storedBytes {
		return realtime.ErrCapacity
	}
	if err := ygo.ValidateUpdate(update); err != nil {
		return realtime.ErrInvalid
	}
	if err := ygo.ApplyUpdateWithOrigin(room.document, update, client); err != nil {
		return realtime.ErrInvalid
	}
	room.digests[digest] = struct{}{}
	room.stateBytes += len(update)
	p.storedBytes += len(update)
	return nil
}

func messageData(event string, data any) (any, error) {
	if !realtimehub.ValidName(event) || strings.HasPrefix(event, "molecule:") {
		return nil, realtime.ErrInvalid
	}
	if event == UpdateEvent || event == AwarenessEvent {
		value, ok := data.([]byte)
		if !ok || len(value) == 0 || len(value) > realtime.MaxFrameBytes {
			return nil, realtime.ErrInvalid
		}
		return bytes.Clone(value), nil
	}
	encoded, err := json.Marshal(data)
	if err != nil || len(encoded) > realtime.MaxFrameBytes {
		return nil, realtime.ErrInvalid
	}
	return json.RawMessage(encoded), nil
}

func (state *roomState) relay(exclude, event string, data any) []Message {
	batch := make([]Message, 0, len(state.room.Clients))
	for _, client := range state.room.Clients {
		if client != exclude {
			batch = append(batch, Message{RoomID: state.room.ID, ClientID: client, Event: event, Data: data})
		}
	}
	return batch
}

func (p *Provider) queueSpace(batch []Message) error {
	if p.config.Send != nil {
		return nil
	}
	if len(p.pending)+len(batch) > p.config.MaxPending {
		return realtime.ErrBackpressure
	}
	remaining := maxPendingBytes - p.pendingBytes
	for _, message := range batch {
		remaining -= dataBytes(message.Data)
		if remaining < 0 {
			return realtime.ErrBackpressure
		}
	}
	return nil
}

func (p *Provider) enqueue(batch []Message) error {
	if p.config.Send != nil {
		return nil
	}
	if err := p.queueSpace(batch); err != nil {
		return err
	}
	for _, message := range batch {
		p.pendingBytes += dataBytes(message.Data)
		p.pending = append(p.pending, cloneMessage(message))
	}
	return nil
}

func (p *Provider) send(ctx context.Context, batch []Message) error {
	if p.config.Send == nil {
		return nil
	}
	var result error
	for _, message := range batch {
		if err := ctx.Err(); err != nil {
			return errors.Join(result, err)
		}
		if err := p.config.Send(ctx, cloneMessage(message)); err != nil {
			result = errors.Join(result, err)
		}
	}
	return result
}

func dataBytes(value any) int {
	switch value := value.(type) {
	case []byte:
		return len(value)
	case json.RawMessage:
		return len(value)
	default:
		return 0
	}
}

func cloneMessage(message Message) Message {
	switch value := message.Data.(type) {
	case []byte:
		message.Data = bytes.Clone(value)
	case json.RawMessage:
		message.Data = json.RawMessage(bytes.Clone(value))
	}
	return message
}

func (p *Provider) OnMessage(handler realtime.MessageHandler) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.closed && handler != nil {
		p.messages = append(p.messages, handler)
	}
}

func (p *Provider) OnConnection(handler realtime.ConnectionHandler) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.closed && handler != nil {
		p.connections = append(p.connections, handler)
	}
}

func (p *Provider) OnDisconnection(handler realtime.DisconnectionHandler) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.closed && handler != nil {
		p.disconnects = append(p.disconnects, handler)
	}
}

func (p *Provider) OnJoinRequest(guard realtime.JoinGuard) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.closed && guard != nil {
		p.guards = append(p.guards, guard)
	}
}
