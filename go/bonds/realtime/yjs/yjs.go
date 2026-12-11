// Package yjs implements the Yjs collaboration wire protocol with native Go documents.
package yjs

import (
	"context"
	"encoding/json"
	"maps"
	"slices"
	"strconv"
	"sync"
	"time"

	ygo "github.com/Deln0r/ygo"
	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/internal/realtimehub"
)

const UpdateEvent = "yjs:update"
const AwarenessEvent = "yjs:awareness"

const maxDocumentBytes = 8 << 20
const maxProviderBytes = 64 << 20
const maxPendingBytes = 8 << 20

type Message struct {
	RoomID, ClientID, Event string
	Data                    any
}

type Config struct {
	Send         func(context.Context, Message) error
	RoomID       func() string
	Clock        func() time.Time
	MaxRooms     int
	MaxClients   int
	MaxPending   int
	AwarenessTTL time.Duration
}

type membership struct {
	joined time.Time
	synced bool
}

type roomState struct {
	room           realtime.Room
	options        realtime.RoomOptions
	document       *ygo.Doc
	awareness      *ygo.Awareness
	serverPresence bool
	members        map[string]*membership
	ownerByID      map[uint64]string
	digests        map[[32]byte]struct{}
	stateBytes     int
}

type Provider struct {
	config       Config
	mu           sync.Mutex
	closed       bool
	roomCount    uint64
	rooms        map[string]*roomState
	roomOrder    []string
	clients      map[string]struct{}
	clientOrder  []string
	storedBytes  int
	pendingBytes int
	pending      []Message
	guards       []realtime.JoinGuard
	messages     []realtime.MessageHandler
	connections  []realtime.ConnectionHandler
	disconnects  []realtime.DisconnectionHandler
	closing      context.CancelFunc
}

var _ realtime.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.MaxRooms == 0 {
		config.MaxRooms = 128
	}
	if config.MaxClients == 0 {
		config.MaxClients = 256
	}
	if config.MaxPending == 0 {
		config.MaxPending = 128
	}
	if config.AwarenessTTL == 0 {
		config.AwarenessTTL = 30 * time.Second
	}
	if config.MaxRooms < 1 || config.MaxRooms > 4096 || config.MaxClients < 1 || config.MaxClients > 4096 ||
		config.MaxPending < 1 || config.MaxPending > 4096 || config.AwarenessTTL < time.Second {
		return nil, realtime.ErrInvalid
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	ctx, cancel := context.WithCancel(context.Background())
	p := &Provider{config: config, rooms: make(map[string]*roomState), clients: make(map[string]struct{}), closing: cancel}
	go p.sweep(ctx)
	return p, nil
}

func (*Provider) Name() string { return "yjs" }

func (p *Provider) CreateRoom(ctx context.Context, name string, options realtime.RoomOptions) (realtime.Room, error) {
	if err := ctx.Err(); err != nil {
		return realtime.Room{}, err
	}
	if !realtimehub.ValidName(name) || options.MaxClients < 0 || options.MaxClients > p.config.MaxClients {
		return realtime.Room{}, realtime.ErrInvalid
	}
	var id string
	if p.config.RoomID != nil {
		id = p.config.RoomID()
		if !realtimehub.ValidName(id) {
			return realtime.Room{}, realtime.ErrInvalid
		}
	}
	metadata, err := copyMetadata(options.Metadata)
	if err != nil {
		return realtime.Room{}, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return realtime.Room{}, realtime.ErrClosed
	}
	if len(p.rooms) >= p.config.MaxRooms {
		return realtime.Room{}, realtime.ErrCapacity
	}
	if id == "" {
		p.roomCount++
		id = "room_" + strconv.FormatUint(p.roomCount, 10)
	}
	if p.rooms[id] != nil {
		return realtime.Room{}, realtime.ErrInvalid
	}
	doc := ygo.NewDoc()
	awareness := ygo.NewAwareness(doc.ClientID())
	awareness.SetMaxClients(p.config.MaxClients * 8)
	_ = awareness.SetLocalStateJSON(map[string]any{})
	state := &roomState{
		room: realtime.Room{ID: id, Name: name, Clients: []string{}, Metadata: metadata}, options: options,
		document: doc, awareness: awareness, members: make(map[string]*membership), ownerByID: make(map[uint64]string), digests: make(map[[32]byte]struct{}),
	}
	p.rooms[id] = state
	p.roomOrder = append(p.roomOrder, id)
	return snapshot(state), nil
}

func (p *Provider) JoinRoom(ctx context.Context, roomID, clientID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !realtimehub.ValidName(clientID) {
		return realtime.ErrInvalid
	}
	p.mu.Lock()
	guards := slices.Clone(p.guards)
	before := p.rooms[roomID]
	closed := p.closed
	p.mu.Unlock()
	if closed {
		return realtime.ErrClosed
	}
	if before == nil {
		return realtime.ErrUnknownRoom
	}
	for _, guard := range guards {
		if ok, err := guard(ctx, realtime.JoinRequest{Room: roomID, ClientID: clientID, Subject: clientID}); err != nil || !ok {
			return realtime.ErrDenied
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return p.join(ctx, before, clientID, len(guards))
}

func (p *Provider) join(ctx context.Context, before *roomState, clientID string, guardCount int) error {
	p.mu.Lock()
	state := p.rooms[before.room.ID]
	if p.closed || state != before || len(p.guards) != guardCount {
		p.mu.Unlock()
		return realtime.ErrDenied
	}
	member := state.members[clientID]
	if member != nil && member.synced {
		p.mu.Unlock()
		return nil
	}
	_, connected := p.clients[clientID]
	if member == nil && state.options.MaxClients > 0 && len(state.members) >= state.options.MaxClients ||
		!connected && len(p.clients) >= p.config.MaxClients {
		p.mu.Unlock()
		return realtime.ErrCapacity
	}
	batch := []Message{{RoomID: state.room.ID, ClientID: clientID, Event: UpdateEvent, Data: ygo.EncodeStateAsUpdate(state.document)}}
	peers := state.awareness.ClientIDs()
	if !state.serverPresence {
		peers = slices.DeleteFunc(peers, func(id uint64) bool { return id == state.awareness.ClientID() })
	}
	if len(peers) > 0 {
		batch = append(batch, Message{RoomID: state.room.ID, ClientID: clientID, Event: AwarenessEvent, Data: state.awareness.Encode(peers)})
	}
	if err := p.enqueue(batch); err != nil {
		p.mu.Unlock()
		return err
	}
	if member == nil {
		member = &membership{joined: p.config.Clock().UTC()}
		state.members[clientID] = member
		state.room.Clients = append(state.room.Clients, clientID)
	}
	var callbacks []realtime.ConnectionHandler
	if !connected {
		p.clients[clientID] = struct{}{}
		p.clientOrder = append(p.clientOrder, clientID)
		callbacks = slices.Clone(p.connections)
	}
	if p.config.Send == nil {
		member.synced = true
	}
	p.mu.Unlock()
	for _, callback := range callbacks {
		invoke(func() { callback(clientID) })
	}
	if err := p.send(ctx, batch); err != nil {
		return err
	}
	p.mu.Lock()
	if state.members[clientID] == member {
		member.synced = true
	}
	p.mu.Unlock()
	return nil
}

func (p *Provider) LeaveRoom(ctx context.Context, roomID, clientID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return realtime.ErrClosed
	}
	state := p.rooms[roomID]
	if state == nil {
		p.mu.Unlock()
		return realtime.ErrUnknownRoom
	}
	if state.members[clientID] == nil {
		p.mu.Unlock()
		return nil
	}
	delete(state.members, clientID)
	state.room.Clients = slices.DeleteFunc(state.room.Clients, func(id string) bool { return id == clientID })
	if len(state.members) == 0 && !state.options.Persistent {
		delete(p.rooms, roomID)
		p.roomOrder = slices.DeleteFunc(p.roomOrder, func(id string) bool { return id == roomID })
		p.storedBytes -= state.stateBytes
		p.mu.Unlock()
		return nil
	}
	var removed []uint64
	for id, owner := range state.ownerByID {
		if owner == clientID {
			removed = append(removed, id)
			delete(state.ownerByID, id)
			state.awareness.RemoveState(id)
		}
	}
	legacy := uint64(ClientIDToAwarenessID(clientID))
	if legacy != state.awareness.ClientID() && state.ownerByID[legacy] == "" && state.awareness.States()[legacy] != nil && !slices.Contains(removed, legacy) {
		removed = append(removed, legacy)
		state.awareness.RemoveState(legacy)
	}
	slices.Sort(removed)
	var batch []Message
	if len(removed) != 0 {
		batch = state.relay("", AwarenessEvent, state.awareness.Encode(removed))
	}
	err := p.enqueue(batch)
	p.mu.Unlock()
	if err != nil {
		return err
	}
	return p.send(ctx, batch)
}

func (p *Provider) SendTo(ctx context.Context, clientID, event string, data any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	value, err := messageData(event, data)
	if err != nil {
		return err
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return realtime.ErrClosed
	}
	if _, connected := p.clients[clientID]; !connected {
		p.mu.Unlock()
		return realtime.ErrUnknownClient
	}
	var roomID string
	for _, id := range p.roomOrder {
		if p.rooms[id].members[clientID] != nil {
			roomID = id
			break
		}
	}
	batch := []Message{{RoomID: roomID, ClientID: clientID, Event: event, Data: value}}
	err = p.enqueue(batch)
	p.mu.Unlock()
	if err != nil {
		return err
	}
	return p.send(ctx, batch)
}

func (p *Provider) Rooms() []realtime.Room {
	p.mu.Lock()
	defer p.mu.Unlock()
	rooms := make([]realtime.Room, 0, len(p.rooms))
	for _, id := range p.roomOrder {
		rooms = append(rooms, snapshot(p.rooms[id]))
	}
	return rooms
}

func (p *Provider) Presence(roomID string) []realtime.Presence {
	p.mu.Lock()
	defer p.mu.Unlock()
	var result = make([]realtime.Presence, 0)
	if state := p.rooms[roomID]; state != nil {
		states := state.awareness.States()
		awareness := make(map[string]map[string]any)
		for _, id := range slices.Sorted(maps.Keys(states)) {
			actor := state.ownerByID[id]
			if actor != "" && awareness[actor] == nil {
				var value map[string]any
				if json.Unmarshal(states[id], &value) == nil {
					awareness[actor] = value
				}
			}
		}
		for _, client := range state.room.Clients {
			current := realtime.Presence{ClientID: client, JoinedAt: state.members[client].joined}
			value := awareness[client]
			if value == nil {
				legacy := uint64(ClientIDToAwarenessID(client))
				if legacy != state.awareness.ClientID() && state.ownerByID[legacy] == "" {
					_ = json.Unmarshal(states[legacy], &value)
				}
			}
			if value != nil {
				current.Metadata = map[string]any{"awareness": value}
			}
			result = append(result, current)
		}
	}
	return result
}

// GetDoc returns an independent replica. Use EditDocument to commit server edits.
func (p *Provider) GetDoc(roomID string) *ygo.Doc {
	replica, _ := p.documentSnapshot(roomID)
	return replica
}

func (p *Provider) documentSnapshot(roomID string) (*ygo.Doc, *roomState) {
	p.mu.Lock()
	room := p.rooms[roomID]
	p.mu.Unlock()
	if room == nil {
		return nil, nil
	}
	clone := ygo.NewDoc()
	if ygo.ApplyUpdate(clone, ygo.EncodeStateAsUpdate(room.document)) != nil {
		return nil, nil
	}
	return clone, room
}

// EditDocument merges a server-side edit without exposing mutable provider state.
func (p *Provider) EditDocument(ctx context.Context, roomID string, edit func(*ygo.Doc) error) error {
	if edit == nil {
		return realtime.ErrInvalid
	}
	replica, room := p.documentSnapshot(roomID)
	if replica == nil {
		return realtime.ErrUnknownRoom
	}
	before := ygo.EncodeStateVector(replica)
	if err := edit(replica); err != nil {
		return err
	}
	update, err := ygo.EncodeDiff(replica, before)
	if err != nil {
		return realtime.ErrInvalid
	}
	return p.apply(ctx, Message{RoomID: roomID, Event: UpdateEvent, Data: update}, false, room)
}

// GetAwareness returns an independent copy of current awareness state.
func (p *Provider) GetAwareness(roomID string) *ygo.Awareness {
	p.mu.Lock()
	room := p.rooms[roomID]
	p.mu.Unlock()
	if room == nil {
		return nil
	}
	clone := ygo.NewAwareness(room.awareness.ClientID())
	if _, err := clone.Apply(room.awareness.EncodeLive(), "snapshot"); err != nil {
		return nil
	}
	return clone
}

func (p *Provider) Pending() []Message {
	p.mu.Lock()
	defer p.mu.Unlock()
	result := p.pending
	p.pending, p.pendingBytes = nil, 0
	return result
}

func (p *Provider) Close() error {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	p.closing()
	clients := p.clientOrder
	callbacks := slices.Clone(p.disconnects)
	clear(p.clients)
	clear(p.rooms)
	p.roomOrder, p.clientOrder, p.pending, p.guards = nil, nil, nil, nil
	p.messages, p.connections, p.disconnects = nil, nil, nil
	p.pendingBytes, p.storedBytes = 0, 0
	p.mu.Unlock()
	for _, id := range clients {
		for _, callback := range callbacks {
			invoke(func() { callback(id, "close") })
		}
	}
	return nil
}

func snapshot(state *roomState) realtime.Room {
	room := state.room
	room.Clients = slices.Clone(room.Clients)
	room.Metadata, _ = copyMetadata(room.Metadata)
	return room
}

func copyMetadata(metadata map[string]any) (map[string]any, error) {
	if metadata == nil {
		return nil, nil
	}
	encoded, err := json.Marshal(metadata)
	if err != nil || len(encoded) > 64<<10 {
		return nil, realtime.ErrInvalid
	}
	var copied map[string]any
	if err := json.Unmarshal(encoded, &copied); err != nil {
		return nil, realtime.ErrInvalid
	}
	return copied, nil
}

func invoke(callback func()) {
	defer func() { _ = recover() }()
	callback()
}
