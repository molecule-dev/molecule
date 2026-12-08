// Package videomeetings defines scheduled meeting providers.
package videomeetings

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "video-meetings"

var ErrUnbonded = errors.New("video meetings provider is not configured")
var ErrNotFound = errors.New("video meeting does not exist")

type Type string

const (
	Instant   Type = "instant"
	Scheduled Type = "scheduled"
	Recurring Type = "recurring"
	Live      Type = "live"
	Upcoming  Type = "upcoming"
)

type Settings struct {
	HostVideo        *bool          `json:"hostVideo,omitempty"`
	ParticipantVideo *bool          `json:"participantVideo,omitempty"`
	JoinBeforeHost   *bool          `json:"joinBeforeHost,omitempty"`
	MuteUponEntry    *bool          `json:"muteUponEntry,omitempty"`
	WaitingRoom      *bool          `json:"waitingRoom,omitempty"`
	AutoRecording    string         `json:"autoRecording,omitempty"`
	Extra            map[string]any `json:"extra,omitempty"`
}

type CreateOptions struct {
	Topic           string
	StartTime       *time.Time
	DurationMinutes *int
	Agenda          *string
	Password        *string
	Settings        *Settings
	Type            Type
	Timezone        *string
}

type UpdateOptions struct {
	Topic           *string
	StartTime       *time.Time
	DurationMinutes *int
	Agenda          *string
	Password        *string
	Settings        *Settings
	Timezone        *string
}

type ListOptions struct {
	Type      Type
	PageSize  *int
	PageToken string
}

type Meeting struct {
	ID              string     `json:"id"`
	Topic           string     `json:"topic"`
	JoinURL         string     `json:"joinUrl"`
	MeetingCode     string     `json:"meetingCode,omitempty"`
	Password        *string    `json:"password,omitempty"`
	StartTime       *time.Time `json:"startTime,omitempty"`
	DurationMinutes *int       `json:"durationMinutes,omitempty"`
	Agenda          *string    `json:"agenda,omitempty"`
	Type            Type       `json:"type,omitempty"`
	Timezone        *string    `json:"timezone,omitempty"`
	Settings        *Settings  `json:"settings,omitempty"`
	// StartURL is a host credential. Participant-facing JSON never includes it.
	StartURL string `json:"-"`
}

type Page struct {
	Meetings      []Meeting `json:"meetings"`
	NextPageToken string    `json:"nextPageToken,omitempty"`
}

type Provider interface {
	Create(context.Context, string, CreateOptions) (Meeting, error)
	Get(context.Context, string) (*Meeting, error)
	Update(context.Context, string, UpdateOptions) (Meeting, error)
	Delete(context.Context, string) error
	List(context.Context, string, ListOptions) (Page, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func Create(ctx context.Context, registry *bond.Registry, user string, options CreateOptions) (Meeting, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Meeting{}, err
	}
	return provider.Create(ctx, user, options)
}

func Get(ctx context.Context, registry *bond.Registry, id string) (*Meeting, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Get(ctx, id)
}

func Update(ctx context.Context, registry *bond.Registry, id string, options UpdateOptions) (Meeting, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Meeting{}, err
	}
	return provider.Update(ctx, id, options)
}

func Delete(ctx context.Context, registry *bond.Registry, id string) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.Delete(ctx, id)
}

func List(ctx context.Context, registry *bond.Registry, user string, options ListOptions) (Page, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Page{}, err
	}
	return provider.List(ctx, user, options)
}
