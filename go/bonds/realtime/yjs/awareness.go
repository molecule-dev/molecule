package yjs

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"math"
	"slices"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/realtime"
)

const maxAwarenessJSON = 16 << 10

// ClientIDToAwarenessID preserves the upstream 32-bit UTF-16 FNV-1a convention.
func ClientIDToAwarenessID(clientID string) uint32 {
	hash := uint32(2166136261)
	for _, unit := range utf16.Encode([]rune(clientID)) {
		hash = (hash ^ uint32(unit)) * 16777619
	}
	return hash
}

type awarenessEntry struct {
	id    uint64
	clear bool
}

func decodeAwareness(raw []byte, maxEntries uint64) ([]awarenessEntry, bool) {
	count, size := binary.Uvarint(raw)
	if size <= 0 || count > maxEntries {
		return nil, false
	}
	raw = raw[size:]
	entries := make([]awarenessEntry, 0, count)
	for range count {
		id, idBytes := binary.Uvarint(raw)
		if idBytes <= 0 || id > 1<<53-1 {
			return nil, false
		}
		raw = raw[idBytes:]
		clock, clockBytes := binary.Uvarint(raw)
		if clockBytes <= 0 || clock > 1<<32-1 {
			return nil, false
		}
		raw = raw[clockBytes:]
		length, lengthBytes := binary.Uvarint(raw)
		if lengthBytes <= 0 || length > maxAwarenessJSON || length > uint64(len(raw)-lengthBytes) {
			return nil, false
		}
		state := bytes.TrimSpace(raw[lengthBytes : lengthBytes+int(length)])
		raw = raw[lengthBytes+int(length):]
		clear := bytes.Equal(state, []byte("null"))
		if !clear && (len(state) == 0 || state[0] != '{' || !json.Valid(state)) {
			return nil, false
		}
		entries = append(entries, awarenessEntry{id: id, clear: clear})
	}
	return entries, len(raw) == 0
}

// SetLocalAwareness publishes server-owned presence. A nil state removes it.
func (p *Provider) SetLocalAwareness(ctx context.Context, roomID string, state map[string]any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	var raw []byte
	if state != nil {
		var err error
		raw, err = json.Marshal(state)
		if err != nil || len(raw) > maxAwarenessJSON {
			return realtime.ErrInvalid
		}
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return realtime.ErrClosed
	}
	room := p.rooms[roomID]
	if room == nil {
		p.mu.Unlock()
		return realtime.ErrUnknownRoom
	}
	batch, err := p.commitLocalAwareness(room, raw)
	p.mu.Unlock()
	if err != nil {
		return err
	}
	return p.send(ctx, batch)
}

// commitLocalAwareness reserves outbound capacity before advancing the local clock.
func (p *Provider) commitLocalAwareness(room *roomState, raw []byte) ([]Message, error) {
	if raw == nil && !room.serverPresence {
		return nil, nil
	}
	id := room.awareness.ClientID()
	clock, _, _ := room.awareness.Meta(id)
	if clock == math.MaxUint32 {
		return nil, realtime.ErrCapacity
	}
	payload := raw
	if payload == nil {
		payload = []byte("null")
	}
	update := binary.AppendUvarint(nil, 1)
	update = binary.AppendUvarint(update, id)
	update = binary.AppendUvarint(update, uint64(clock)+1)
	update = binary.AppendUvarint(update, uint64(len(payload)))
	update = append(update, payload...)
	batch := room.relay("", AwarenessEvent, update)
	if err := p.enqueue(batch); err != nil {
		return nil, err
	}
	room.awareness.SetLocalState(raw)
	room.serverPresence = raw != nil
	return batch, nil
}

func (room *roomState) applyAwareness(raw []byte, client string) error {
	maxEntries := uint64(256)
	if client != "" {
		maxEntries = 8
	}
	entries, ok := decodeAwareness(raw, maxEntries)
	if !ok {
		return realtime.ErrInvalid
	}
	owned := make(map[uint64]struct{})
	if client != "" {
		for id, owner := range room.ownerByID {
			if owner == client {
				owned[id] = struct{}{}
			}
		}
		for _, entry := range entries {
			owner := room.ownerByID[entry.id]
			if entry.id == room.awareness.ClientID() || owner != "" && owner != client || entry.clear && owner != client {
				return realtime.ErrDenied
			}
			owned[entry.id] = struct{}{}
		}
		if len(owned) > 8 {
			return realtime.ErrCapacity
		}
	}
	summary, err := room.awareness.Apply(raw, client)
	if err != nil {
		return realtime.ErrInvalid
	}
	if client != "" {
		for _, id := range slices.Concat(summary.Added, summary.Updated) {
			room.ownerByID[id] = client
		}
	}
	return nil
}

func (p *Provider) sweep(ctx context.Context) {
	ticker := time.NewTicker(min(5*time.Second, p.config.AwarenessTTL/2))
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			p.expireAwareness(ctx)
		}
	}
}

func (p *Provider) expireAwareness(ctx context.Context) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	var batches [][]Message
	for _, roomID := range p.roomOrder {
		room := p.rooms[roomID]
		if room.serverPresence {
			_, updated, _ := room.awareness.Meta(room.awareness.ClientID())
			if time.Since(updated) >= p.config.AwarenessTTL/2 {
				if raw, ok := room.awareness.LocalState(); ok {
					if batch, err := p.commitLocalAwareness(room, raw); err == nil {
						batches = append(batches, batch)
					}
				}
			}
		}
		removed := room.awareness.SweepOutdated(p.config.AwarenessTTL)
		if len(removed) == 0 {
			continue
		}
		for _, id := range removed {
			delete(room.ownerByID, id)
		}
		batch := room.relay("", AwarenessEvent, room.awareness.Encode(removed))
		if p.enqueue(batch) == nil {
			batches = append(batches, batch)
		}
	}
	p.mu.Unlock()
	for _, batch := range batches {
		_ = p.send(ctx, batch)
	}
}
