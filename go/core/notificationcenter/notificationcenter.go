// Package notificationcenter defines ownership-scoped in-app notifications.
package notificationcenter

import "context"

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
