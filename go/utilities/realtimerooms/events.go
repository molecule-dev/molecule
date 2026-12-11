package realtimerooms

import (
	"context"
	"encoding/json"
	"strings"
	"sync/atomic"
	"time"

	"github.com/molecule-dev/molecule/go/core/realtime"
)

type Event struct {
	RoomID  string          `json:"roomId"`
	Kind    string          `json:"kind"`
	Payload json.RawMessage `json:"payload"`
	SentAt  time.Time       `json:"sentAt"`
}

type BroadcastOptions struct {
	Kind    string
	Payload any
	SentAt  *time.Time
}

type Handler func(context.Context, Event)

type subscription struct {
	actor   string
	handler Handler
	active  atomic.Bool
	stop    func() bool
}

type wireEvent struct {
	RoomID  string          `json:"roomId"`
	Payload json.RawMessage `json:"payload"`
	SentAt  string          `json:"sentAt"`
}

// AuthorizeJoin uses the subject assigned by the transport's authentication hook.
func (s *Service) AuthorizeJoin(ctx context.Context, request realtime.JoinRequest) (bool, error) {
	id, ok := strings.CutPrefix(request.Room, channelPrefix)
	if !ok || request.Subject == "" {
		return false, nil
	}
	_, err := s.AssertCanAct(ctx, id, request.Subject, Guest)
	return err == nil, err
}

func (s *Service) Broadcast(ctx context.Context, roomID, actor string, options BroadcastOptions) (Event, error) {
	if !validTerm(options.Kind) || strings.HasPrefix(options.Kind, "molecule:") {
		return Event{}, ErrInvalid
	}
	scoped, hasScope := s.publisher.(realtime.SubjectPublisher)
	var subjects []string
	if hasScope {
		members, err := s.listMembers(ctx, roomID, actor, s.minimumRole)
		if err != nil {
			return Event{}, err
		}
		subjects = make([]string, 0, len(members))
		for _, member := range members {
			subjects = append(subjects, member.UserID)
		}
	} else if _, err := s.AssertCanAct(ctx, roomID, actor, s.minimumRole); err != nil {
		return Event{}, err
	}
	payload, err := json.Marshal(options.Payload)
	if err != nil || len(payload) > realtime.MaxFrameBytes-512 {
		return Event{}, ErrInvalid
	}
	sentAt := stamp(s.clock())
	if options.SentAt != nil {
		sentAt = stamp(*options.SentAt)
	}
	envelope := wireEvent{RoomID: roomID, Payload: payload, SentAt: timeString(sentAt)}
	channel := ChannelFor(roomID)
	if hasScope {
		err = scoped.BroadcastToSubjects(ctx, channel, options.Kind, envelope, subjects)
	} else {
		err = s.publisher.Broadcast(ctx, channel, options.Kind, envelope)
	}
	if err != nil {
		return Event{}, err
	}
	event := Event{RoomID: roomID, Kind: options.Kind, Payload: payload, SentAt: sentAt}
	s.dispatch(ctx, event)
	return event, nil
}

func (s *Service) Subscribe(ctx context.Context, roomID, actor string, handler Handler) (func(), error) {
	if handler == nil {
		return nil, ErrInvalid
	}
	for range 3 {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		s.mu.Lock()
		generation := s.revocations
		s.mu.Unlock()
		if _, err := s.AssertCanAct(ctx, roomID, actor, Guest); err != nil {
			return nil, err
		}
		s.mu.Lock()
		if s.revocations != generation {
			s.mu.Unlock()
			continue
		}
		if s.count >= 4096 {
			s.mu.Unlock()
			return nil, realtime.ErrCapacity
		}
		subscriber := &subscription{actor: actor, handler: handler}
		subscriber.active.Store(true)
		detach := func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			s.removeHandler(roomID, subscriber)
		}
		if s.handlers[roomID] == nil {
			s.handlers[roomID] = make(map[*subscription]struct{})
		}
		s.handlers[roomID][subscriber] = struct{}{}
		s.count++
		subscriber.stop = context.AfterFunc(ctx, detach)
		s.mu.Unlock()
		return detach, nil
	}
	return nil, &UnauthorizedRoomActionError{RoomID: roomID, UserID: actor, RequiredRole: Guest}
}

func (s *Service) detach(roomID, actor string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// A subscriber may have read membership before this revocation committed.
	s.revocations++
	for handler := range s.handlers[roomID] {
		if actor == "" || handler.actor == actor {
			s.removeHandler(roomID, handler)
		}
	}
}

func (s *Service) removeHandler(roomID string, handler *subscription) {
	if handler.active.Swap(false) {
		handler.stop()
		delete(s.handlers[roomID], handler)
		s.count--
		if len(s.handlers[roomID]) == 0 {
			delete(s.handlers, roomID)
		}
	}
}

func (s *Service) receive(ctx context.Context, channel, client, kind string, incoming json.RawMessage) {
	id, scoped := strings.CutPrefix(channel, channelPrefix)
	if !scoped || !validTerm(kind) || strings.HasPrefix(kind, "molecule:") || !json.Valid(incoming) {
		return
	}
	if _, err := s.AssertCanAct(ctx, id, s.transport.ClientSubject(client), s.minimumRole); err != nil {
		return
	}
	event := Event{RoomID: id, Kind: kind, Payload: incoming, SentAt: stamp(s.clock())}
	var envelope wireEvent
	if json.Unmarshal(incoming, &envelope) == nil && len(envelope.Payload) != 0 {
		event.Payload = envelope.Payload
		if sentAt, err := time.Parse(time.RFC3339Nano, envelope.SentAt); err == nil {
			event.SentAt = stamp(sentAt)
		}
	}
	s.dispatch(ctx, event)
}

func (s *Service) dispatch(ctx context.Context, event Event) {
	s.mu.Lock()
	current := make([]*subscription, 0, len(s.handlers[event.RoomID]))
	for handler := range s.handlers[event.RoomID] {
		current = append(current, handler)
	}
	s.mu.Unlock()
	for _, handler := range current {
		if _, err := s.AssertCanAct(ctx, event.RoomID, handler.actor, Guest); err == nil && handler.active.Load() {
			delivery := event
			delivery.Payload = append(json.RawMessage(nil), event.Payload...)
			invokeHandler(ctx, handler.handler, delivery)
		}
	}
}

func invokeHandler(ctx context.Context, handler Handler, event Event) {
	defer func() { _ = recover() }()
	handler(ctx, event)
}
