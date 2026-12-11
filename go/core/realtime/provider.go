package realtime

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"sync"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var ErrProvider = errors.New("realtime: configure an application provider")

type registration func(Provider)

// Service resolves realtime capabilities through an application registry.
// Handlers can be registered before the transport is available.
type Service struct {
	registry     *bond.Registry
	attachMu     sync.Mutex
	mu           sync.Mutex
	applying     bool
	activating   Provider
	pending      []registration
	roomPolicies []registration
}

func New(registry *bond.Registry) *Service {
	if registry == nil {
		registry = new(bond.Registry)
	}
	return &Service{registry: registry}
}

func (s *Service) SetProvider(provider Provider) error {
	if provider == nil || nilValue(reflect.ValueOf(provider)) {
		return ErrProvider
	}
	s.attachMu.Lock()
	defer s.attachMu.Unlock()
	s.mu.Lock()
	s.applying = true
	var installed []registration
	appliedPolicies := 0
	for len(s.pending) > 0 || appliedPolicies < len(s.roomPolicies) {
		policies := slices.Clone(s.roomPolicies[appliedPolicies:])
		appliedPolicies += len(policies)
		batch := s.pending
		s.pending = nil
		s.mu.Unlock()
		for _, policy := range policies {
			if err := install(provider, policy); err != nil {
				s.mu.Lock()
				s.pending = append(append(installed, batch...), s.pending...)
				s.applying = false
				s.mu.Unlock()
				return err
			}
		}
		for i, attach := range batch {
			if err := install(provider, attach); err != nil {
				s.mu.Lock()
				s.pending = append(append(installed, batch[i:]...), s.pending...)
				s.applying = false
				s.mu.Unlock()
				return err
			}
			installed = append(installed, attach)
		}
		s.mu.Lock()
	}
	s.applying = false
	s.activating = provider
	s.mu.Unlock()
	err := bond.Replace(s.registry, Category, provider)
	s.mu.Lock()
	s.activating = nil
	s.mu.Unlock()
	return err
}

func nilValue(value reflect.Value) bool {
	switch value.Kind() {
	case reflect.Chan, reflect.Func, reflect.Map, reflect.Pointer, reflect.Slice:
		return value.IsNil()
	default:
		return false
	}
}

func install(provider Provider, attach registration) (err error) {
	defer func() {
		if recover() != nil {
			err = errors.New("realtime: provider rejected a handler registration")
		}
	}()
	attach(provider)
	return nil
}

func (s *Service) GetProvider() (Provider, error) {
	provider, err := bond.RequireSingleton[Provider](s.registry, Category)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrProvider, err)
	}
	return provider, nil
}

func (s *Service) HasProvider() bool {
	_, found := bond.GetSingleton[Provider](s.registry, Category)
	return found
}

func (s *Service) register(attach registration) error {
	s.mu.Lock()
	provider := s.activating
	if provider == nil {
		provider, _ = bond.GetSingleton[Provider](s.registry, Category)
	}
	if s.applying || provider == nil {
		s.pending = append(s.pending, attach)
		s.mu.Unlock()
		return nil
	}
	s.mu.Unlock()
	return install(provider, attach)
}

func (s *Service) OnConnection(handler ConnectionHandler) error {
	if handler == nil {
		return ErrInvalid
	}
	return s.register(func(provider Provider) { provider.OnConnection(handler) })
}

func (s *Service) OnDisconnection(handler DisconnectionHandler) error {
	if handler == nil {
		return ErrInvalid
	}
	return s.register(func(provider Provider) { provider.OnDisconnection(handler) })
}

func (s *Service) OnMessage(handler MessageHandler) error {
	if handler == nil {
		return ErrInvalid
	}
	return s.register(func(provider Provider) { provider.OnMessage(handler) })
}

func (s *Service) OnJoinRequest(guard JoinGuard) error {
	if guard == nil {
		return ErrInvalid
	}
	return s.register(func(provider Provider) { provider.OnJoinRequest(guard) })
}

// OnRoomJoinRequest installs an application guard on transports that expose
// namespace policies. Other providers operate under their own room policy.
func (s *Service) OnRoomJoinRequest(prefix string, guard JoinGuard) error {
	if prefix == "" || guard == nil {
		return ErrInvalid
	}
	attach := func(provider Provider) {
		if rooms, ok := provider.(RoomJoinGuardProvider); ok {
			rooms.OnRoomJoinRequest(prefix, guard)
		}
	}
	s.mu.Lock()
	s.roomPolicies = append(s.roomPolicies, attach)
	provider := s.activating
	if provider == nil {
		provider, _ = bond.GetSingleton[Provider](s.registry, Category)
	}
	applying := s.applying
	s.mu.Unlock()
	if applying || provider == nil {
		return nil
	}
	return install(provider, attach)
}

func (s *Service) CreateRoom(ctx context.Context, name string, opts RoomOptions) (Room, error) {
	provider, err := s.GetProvider()
	if err != nil {
		return Room{}, err
	}
	return provider.CreateRoom(ctx, name, opts)
}

func (s *Service) JoinRoom(ctx context.Context, room, client string) error {
	provider, err := s.GetProvider()
	if err != nil {
		return err
	}
	return provider.JoinRoom(ctx, room, client)
}

func (s *Service) LeaveRoom(ctx context.Context, room, client string) error {
	provider, err := s.GetProvider()
	if err != nil {
		return err
	}
	return provider.LeaveRoom(ctx, room, client)
}

func (s *Service) Broadcast(ctx context.Context, room, event string, payload any) error {
	publisher, err := bond.RequireSingleton[Publisher](s.registry, Category)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrProvider, err)
	}
	return publisher.Broadcast(ctx, room, event, payload)
}

func (s *Service) SendTo(ctx context.Context, client, event string, payload any) error {
	provider, err := s.GetProvider()
	if err != nil {
		return err
	}
	return provider.SendTo(ctx, client, event, payload)
}

func (s *Service) Presence(room string) ([]Presence, error) {
	provider, err := s.GetProvider()
	if err != nil {
		return nil, err
	}
	if lookup, ok := provider.(interface {
		LookupPresence(string) ([]Presence, error)
	}); ok {
		return lookup.LookupPresence(room)
	}
	return provider.Presence(room), nil
}

func (s *Service) Rooms() ([]Room, error) {
	provider, err := s.GetProvider()
	if err != nil {
		return nil, err
	}
	return provider.Rooms(), nil
}

func (s *Service) Close() error {
	provider, err := s.GetProvider()
	if err != nil {
		return err
	}
	return provider.Close()
}
