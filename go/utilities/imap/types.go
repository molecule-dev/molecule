// Package imap provides an authenticated, TLS-protected IMAP mailbox client.
package imap

import (
	"context"
	"crypto/tls"
	"time"
)

type ErrorCode string

const (
	AuthFailed       ErrorCode = "auth-failed"
	ConnectionFailed ErrorCode = "connection-failed"
	FolderNotFound   ErrorCode = "folder-not-found"
	MessageNotFound  ErrorCode = "message-not-found"
	NotConnected     ErrorCode = "not-connected"
	NoFolderSelected ErrorCode = "no-folder-selected"
	ProtocolError    ErrorCode = "protocol-error"
)

type Error struct{ Code ErrorCode }

func (e *Error) Error() string { return "imap: " + string(e.Code) }
func (e *Error) Is(target error) bool {
	other, ok := target.(*Error)
	return ok && other.Code == e.Code
}

type Auth struct {
	User        string
	Password    string `json:"-"`
	AccessToken string `json:"-"`
}

func (Auth) String() string     { return "IMAP credentials" }
func (a Auth) GoString() string { return a.String() }

type Config struct {
	Host string
	Port uint16
	Auth Auth
	// STARTTLS requests a protected upgrade on the configured port, default 143.
	// Implicit TLS uses port 993 by default.
	STARTTLS bool
	TLS      *tls.Config
}

func (Config) String() string     { return "IMAP configuration" }
func (c Config) GoString() string { return c.String() }

type Folder struct {
	Path       string `json:"path"`
	Name       string `json:"name"`
	Delimiter  string `json:"delimiter"`
	SpecialUse string `json:"specialUse,omitempty"`
	Subscribed bool   `json:"subscribed"`
}

type Address struct {
	Name    string `json:"name,omitempty"`
	Address string `json:"address"`
}

type MessageSummary struct {
	UID            uint32    `json:"uid"`
	From           []Address `json:"from"`
	To             []Address `json:"to"`
	Subject        string    `json:"subject"`
	Date           time.Time `json:"date"`
	HasAttachments bool      `json:"hasAttachments"`
	Flags          []string  `json:"flags"`
}

type Attachment struct {
	ContentID   string `json:"contentId,omitempty"`
	Filename    string `json:"filename,omitempty"`
	ContentType string `json:"contentType"`
	Content     []byte `json:"content"`
	Size        int    `json:"size"`
	Inline      bool   `json:"inline"`
}

type FullMessage struct {
	UID         uint32         `json:"uid"`
	From        []Address      `json:"from"`
	To          []Address      `json:"to"`
	Cc          []Address      `json:"cc,omitempty"`
	Subject     string         `json:"subject"`
	Date        time.Time      `json:"date"`
	Text        *string        `json:"text,omitempty"`
	HTML        *string        `json:"html,omitempty"`
	Attachments []Attachment   `json:"attachments"`
	Headers     map[string]any `json:"headers"`
}

type ListOptions struct {
	Folder string
	Limit  int
	Offset int
	Since  time.Time
	Search string
}

type Client interface {
	ListFolders(context.Context) ([]Folder, error)
	SelectFolder(context.Context, string) error
	ListMessages(context.Context, ListOptions) ([]MessageSummary, error)
	FetchMessage(context.Context, uint32) (FullMessage, error)
	MarkRead(context.Context, uint32) error
	MarkUnread(context.Context, uint32) error
	MoveMessage(context.Context, uint32, string) error
	DeleteMessage(context.Context, uint32) error
	Disconnect(context.Context) error
}
