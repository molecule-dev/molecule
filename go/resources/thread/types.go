// Package thread provides owner-scoped conversations, messages, and read cursors.
package thread

import "errors"

var (
	ErrNotFound     = errors.New("thread: thread or message is unavailable")
	ErrInput        = errors.New("thread: invalid input")
	ErrUnauthorized = errors.New("thread: authentication required")
)

type Thread struct {
	ID           string  `json:"id"`
	Title        string  `json:"title"`
	CreatorID    string  `json:"creatorId"`
	ResourceType *string `json:"resourceType"`
	ResourceID   *string `json:"resourceId"`
	Closed       bool    `json:"closed"`
	CreatedAt    string  `json:"createdAt"`
	UpdatedAt    string  `json:"updatedAt"`
}

type Message struct {
	ID        string  `json:"id"`
	ThreadID  string  `json:"threadId"`
	UserID    string  `json:"userId"`
	Body      string  `json:"body"`
	EditedAt  *string `json:"editedAt"`
	CreatedAt string  `json:"createdAt"`
	UpdatedAt string  `json:"updatedAt"`
}

type Create struct {
	Title        string  `json:"title"`
	ResourceType *string `json:"resourceType"`
	ResourceID   *string `json:"resourceId"`
}

type Update struct {
	Title  *string `json:"title"`
	Closed *bool   `json:"closed"`
}

type Query struct {
	ResourceType  *string
	ResourceID    *string
	Closed        *bool
	Limit, Offset int
}

type Page[T any] struct {
	Data   []T   `json:"data"`
	Total  int64 `json:"total"`
	Limit  int   `json:"limit"`
	Offset int   `json:"offset"`
}
