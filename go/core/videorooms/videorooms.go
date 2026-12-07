// Package videorooms defines a provider-neutral video room lifecycle.
package videorooms

import (
	"context"
	"errors"
	"time"
)

const Category = "video-rooms"

var ErrNotFound = errors.New("video rooms: room not found")

type Privacy string

const (
	Private Privacy = "private"
	Public  Privacy = "public"
)

type CreateOptions struct {
	Name            string
	Privacy         Privacy
	ExpiresAt       *time.Time
	MaxParticipants *int
	Recording       *bool
}

type Room struct {
	Name            string     `json:"name"`
	URL             string     `json:"url"`
	Privacy         Privacy    `json:"privacy,omitempty"`
	ExpiresAt       *time.Time `json:"expiresAt,omitempty"`
	MaxParticipants *int       `json:"maxParticipants,omitempty"`
	Recording       *bool      `json:"recording,omitempty"`
}

type Created struct {
	Room
	Token string `json:"token,omitempty"`
}

type TokenOptions struct {
	IsOwner   bool
	UserName  string
	ExpiresAt *time.Time
}

type RecordingStatus string

const (
	Processing RecordingStatus = "processing"
	Ready      RecordingStatus = "ready"
	Failed     RecordingStatus = "failed"
	Deleted    RecordingStatus = "deleted"
)

type Recording struct {
	ID          string          `json:"id"`
	RoomName    string          `json:"roomName"`
	StartedAt   *time.Time      `json:"startedAt,omitempty"`
	Duration    *float64        `json:"duration,omitempty"`
	Status      RecordingStatus `json:"status,omitempty"`
	DownloadURL string          `json:"downloadUrl,omitempty"`
}

type Provider interface {
	CreateRoom(context.Context, CreateOptions) (Created, error)
	DeleteRoom(context.Context, string) error
	GetRoom(context.Context, string) (Room, error)
	CreateMeetingToken(context.Context, string, TokenOptions) (string, error)
	ListRecordings(context.Context, string) ([]Recording, error)
}
