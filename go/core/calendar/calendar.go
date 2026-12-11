// Package calendar defines a provider-neutral, user-scoped calendar API.
package calendar

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "calendar"

var (
	ErrProvider = errors.New("calendar: configure a provider")
	ErrInput    = errors.New("calendar: invalid request")
	ErrResponse = errors.New("calendar: invalid provider response")
	ErrUpstream = errors.New("calendar: upstream request failed")
	ErrToken    = errors.New("calendar: could not refresh credentials")
)

type Credentials struct {
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
	ExpiresAt    *int64 `json:"expiresAt,omitempty"`
}

func (Credentials) String() string     { return "calendar credentials" }
func (c Credentials) GoString() string { return c.String() }

type Result[T any] struct {
	Data        T            `json:"data"`
	Credentials *Credentials `json:"credentials,omitempty"`
}

// Deleted is the successful result of an operation with no response body.
type Deleted struct {
	Credentials *Credentials `json:"credentials,omitempty"`
}

type Summary struct {
	ID          string `json:"id"`
	Summary     string `json:"summary"`
	Description string `json:"description,omitempty"`
	TimeZone    string `json:"timeZone,omitempty"`
	Primary     *bool  `json:"primary,omitempty"`
	AccessRole  string `json:"accessRole,omitempty"`
}

type Attendee struct {
	Email          string `json:"email"`
	DisplayName    string `json:"displayName,omitempty"`
	Optional       *bool  `json:"optional,omitempty"`
	ResponseStatus string `json:"responseStatus,omitempty"`
}

type Event struct {
	ID          string                     `json:"id,omitempty"`
	Summary     string                     `json:"summary"`
	Description *string                    `json:"description,omitempty"`
	Location    *string                    `json:"location,omitempty"`
	Start       string                     `json:"start"`
	End         string                     `json:"end"`
	TimeZone    string                     `json:"timeZone,omitempty"`
	AllDay      *bool                      `json:"allDay,omitempty"`
	Attendees   []Attendee                 `json:"attendees,omitempty"`
	Status      string                     `json:"status,omitempty"`
	HangoutLink string                     `json:"hangoutLink,omitempty"`
	Metadata    map[string]json.RawMessage `json:"metadata,omitempty"`
}

// Update preserves explicitly empty values and distinguishes them from omissions.
type Update struct {
	Summary     *string                    `json:"summary,omitempty"`
	Description *string                    `json:"description,omitempty"`
	Location    *string                    `json:"location,omitempty"`
	Start       *string                    `json:"start,omitempty"`
	End         *string                    `json:"end,omitempty"`
	TimeZone    *string                    `json:"timeZone,omitempty"`
	AllDay      *bool                      `json:"allDay,omitempty"`
	Attendees   *[]Attendee                `json:"attendees,omitempty"`
	Status      *string                    `json:"status,omitempty"`
	HangoutLink *string                    `json:"hangoutLink,omitempty"`
	Metadata    map[string]json.RawMessage `json:"metadata,omitempty"`
}

type Order string

const (
	StartTime Order = "startTime"
	Updated   Order = "updated"
)

type ListOptions struct {
	TimeMin      string `json:"timeMin"`
	TimeMax      string `json:"timeMax"`
	MaxResults   *int   `json:"maxResults,omitempty"`
	SingleEvents *bool  `json:"singleEvents,omitempty"`
	OrderBy      Order  `json:"orderBy,omitempty"`
}

type FreeBusyOptions struct {
	TimeMin         string `json:"timeMin"`
	TimeMax         string `json:"timeMax"`
	DurationMinutes int    `json:"durationMinutes"`
	TimeZone        string `json:"timeZone,omitempty"`
}

type Slot struct {
	Start string `json:"start"`
	End   string `json:"end"`
}

type BusyBlock struct {
	Slot
	CalendarID string `json:"calendarId"`
}

type FreeBusy struct {
	Busy      []BusyBlock `json:"busy"`
	FreeSlots []Slot      `json:"freeSlots"`
}

type Provider interface {
	ListCalendars(context.Context, Credentials) (Result[[]Summary], error)
	ListEvents(context.Context, Credentials, string, ListOptions) (Result[[]Event], error)
	CreateEvent(context.Context, Credentials, string, Event) (Result[Event], error)
	UpdateEvent(context.Context, Credentials, string, string, Update) (Result[Event], error)
	DeleteEvent(context.Context, Credentials, string, string) (Deleted, error)
	FindFreeSlots(context.Context, Credentials, []string, FreeBusyOptions) (Result[FreeBusy], error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if provider, ok := GetOptionalProvider(registry); ok {
		return provider, nil
	}
	return nil, ErrProvider
}

func GetOptionalProvider(registry *bond.Registry) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.Get[Provider](registry, Category)
}

func HasProvider(registry *bond.Registry) bool {
	_, exists := GetOptionalProvider(registry)
	return exists
}

func ListCalendars(ctx context.Context, registry *bond.Registry, credentials Credentials) (Result[[]Summary], error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Result[[]Summary]{}, err
	}
	return provider.ListCalendars(ctx, credentials)
}

func ListEvents(ctx context.Context, registry *bond.Registry, credentials Credentials, calendarID string, options ListOptions) (Result[[]Event], error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Result[[]Event]{}, err
	}
	return provider.ListEvents(ctx, credentials, calendarID, options)
}

func CreateEvent(ctx context.Context, registry *bond.Registry, credentials Credentials, calendarID string, event Event) (Result[Event], error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Result[Event]{}, err
	}
	return provider.CreateEvent(ctx, credentials, calendarID, event)
}

func UpdateEvent(ctx context.Context, registry *bond.Registry, credentials Credentials, calendarID, eventID string, updates Update) (Result[Event], error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Result[Event]{}, err
	}
	return provider.UpdateEvent(ctx, credentials, calendarID, eventID, updates)
}

func DeleteEvent(ctx context.Context, registry *bond.Registry, credentials Credentials, calendarID, eventID string) (Deleted, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Deleted{}, err
	}
	return provider.DeleteEvent(ctx, credentials, calendarID, eventID)
}

func FindFreeSlots(ctx context.Context, registry *bond.Registry, credentials Credentials, calendarIDs []string, options FreeBusyOptions) (Result[FreeBusy], error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Result[FreeBusy]{}, err
	}
	return provider.FindFreeSlots(ctx, credentials, calendarIDs, options)
}
