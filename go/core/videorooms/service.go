package videorooms

import (
	"context"
	"errors"
	"fmt"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var ErrProvider = errors.New("video rooms: configure an application room provider")

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Bind(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	provider, err := bond.RequireSingleton[Provider](registry, Category)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrProvider, err)
	}
	return provider, nil
}

func HasProvider(registry *bond.Registry) bool {
	_, ok := bond.GetSingleton[Provider](registry, Category)
	return ok
}

// Service routes room operations through the active application provider.
type Service struct{ registry *bond.Registry }

var _ Provider = Service{}

func NewService(registry *bond.Registry) Service { return Service{registry: registry} }

func (s Service) CreateRoom(ctx context.Context, options CreateOptions) (Created, error) {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return Created{}, err
	}
	if options.Privacy == "" {
		options.Privacy = Private
	}
	return provider.CreateRoom(ctx, options)
}

func (s Service) DeleteRoom(ctx context.Context, name string) error {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return err
	}
	err = provider.DeleteRoom(ctx, name)
	if errors.Is(err, ErrNotFound) {
		return nil
	}
	return err
}

func (s Service) GetRoom(ctx context.Context, name string) (Room, error) {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return Room{}, err
	}
	return provider.GetRoom(ctx, name)
}

func (s Service) CreateMeetingToken(ctx context.Context, room string, options TokenOptions) (string, error) {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return "", err
	}
	return provider.CreateMeetingToken(ctx, room, options)
}

func (s Service) ListRecordings(ctx context.Context, room string) ([]Recording, error) {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return nil, err
	}
	recordings, err := provider.ListRecordings(ctx, room)
	if err == nil && recordings == nil {
		recordings = []Recording{}
	}
	return recordings, err
}
