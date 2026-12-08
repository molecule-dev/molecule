package yjs

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"slices"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/realtime"
)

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
		if lengthBytes <= 0 || length > 16<<10 || length > uint64(len(raw)-lengthBytes) {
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
