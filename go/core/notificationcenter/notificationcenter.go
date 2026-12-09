// Package notificationcenter defines ownership-scoped in-app notifications.
package notificationcenter

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "notification-center"

type Channel string

const (
	InApp Channel = "inApp"
	Email Channel = "email"
	Push  Channel = "push"
	SMS   Channel = "sms"
)

func (c Channel) Valid() bool {
	return c == InApp || c == Email || c == Push || c == SMS
}

type Notification struct {
	ID        string         `json:"id"`
	UserID    string         `json:"userId"`
	Type      string         `json:"type"`
	Title     string         `json:"title"`
	Body      string         `json:"body"`
	Read      bool           `json:"read"`
	Data      map[string]any `json:"data,omitzero"`
	CreatedAt string         `json:"createdAt"`
}

type Create struct {
	Type, Title, Body string
	Data              map[string]any
	Channels          []Channel
}

type Bulk struct {
	UserID       string
	Notification Create
}

type Preferences struct {
	Email    bool            `json:"email"`
	Push     bool            `json:"push"`
	SMS      bool            `json:"sms"`
	Channels map[string]bool `json:"channels"`
}

type PreferencesPatch struct {
	Email, Push, SMS *bool
	Channels         map[string]bool
}

type Query struct {
	Limit, Offset int
	Read          *bool
	Type          string
	// LimitSet distinguishes an explicit zero-result page from the default limit.
	LimitSet bool `json:"-"`
}

type Page struct {
	Items  []Notification `json:"items"`
	Total  int64          `json:"total"`
	Offset int            `json:"offset"`
	Limit  int            `json:"limit"`
}

// Provider implementations must scope all reads and mutations to the user ID.
type Provider interface {
	Send(context.Context, string, Create) (Notification, error)
	SendBulk(context.Context, []Bulk) ([]Notification, error)
	GetAll(context.Context, string, Query) (Page, error)
	GetUnreadCount(context.Context, string) (int64, error)
	MarkRead(context.Context, string, string) (bool, error)
	MarkAllRead(context.Context, string) error
	Delete(context.Context, string, string) (bool, error)
	GetPreferences(context.Context, string) (Preferences, error)
	SetPreferences(context.Context, string, PreferencesPatch) error
}

var ErrUnbonded = errors.New("notification center provider is not configured")

// SetProvider installs the application's default notification center.
func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

// GetProvider returns the application-scoped notification center.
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

// Send creates a notification for one user.
func Send(ctx context.Context, registry *bond.Registry, userID string, notice Create) (Notification, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Notification{}, err
	}
	return provider.Send(ctx, userID, notice)
}

// SendBulk creates a batch of user-targeted notifications.
func SendBulk(ctx context.Context, registry *bond.Registry, batch []Bulk) ([]Notification, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.SendBulk(ctx, batch)
}

// GetAll returns the user's filtered notification page.
func GetAll(ctx context.Context, registry *bond.Registry, userID string, query Query) (Page, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Page{}, err
	}
	return provider.GetAll(ctx, userID, query)
}

// GetUnreadCount returns the user's unread notification count.
func GetUnreadCount(ctx context.Context, registry *bond.Registry, userID string) (int64, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return 0, err
	}
	return provider.GetUnreadCount(ctx, userID)
}

// MarkRead marks an owned notification as read.
func MarkRead(ctx context.Context, registry *bond.Registry, userID, notificationID string) (bool, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return false, err
	}
	return provider.MarkRead(ctx, userID, notificationID)
}

// MarkAllRead marks every notification owned by the user as read.
func MarkAllRead(ctx context.Context, registry *bond.Registry, userID string) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.MarkAllRead(ctx, userID)
}

// DeleteNotification deletes a notification belonging to the supplied user.
func DeleteNotification(ctx context.Context, registry *bond.Registry, userID, notificationID string) (bool, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return false, err
	}
	return provider.Delete(ctx, userID, notificationID)
}

// GetPreferences returns the notification preferences for one user.
func GetPreferences(ctx context.Context, registry *bond.Registry, userID string) (Preferences, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Preferences{}, err
	}
	return provider.GetPreferences(ctx, userID)
}

// SetPreferences merges notification preferences for the supplied user.
func SetPreferences(ctx context.Context, registry *bond.Registry, userID string, patch PreferencesPatch) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.SetPreferences(ctx, userID, patch)
}
