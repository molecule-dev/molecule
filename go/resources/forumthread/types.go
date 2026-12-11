// Package forumthread manages public forum discussions, moderation, and votes.
package forumthread

import (
	"errors"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

type Status string

const (
	Open     Status = "open"
	Closed   Status = "closed"
	Locked   Status = "locked"
	Archived Status = "archived"
)

var (
	ErrNotFound     = errors.New("forum: thread or reply not found")
	ErrUnavailable  = errors.New("forum: thread is closed for replies")
	ErrInput        = errors.New("forum: invalid input")
	ErrUnauthorized = errors.New("forum: authentication required")
)

type Thread struct {
	ID           string  `json:"id"`
	AuthorID     string  `json:"author_id"`
	CategoryID   *string `json:"category_id"`
	Title        string  `json:"title"`
	Body         string  `json:"body"`
	Slug         string  `json:"slug"`
	Status       Status  `json:"status"`
	Pinned       bool    `json:"is_pinned"`
	VoteScore    int64   `json:"vote_score"`
	ReplyCount   int64   `json:"reply_count"`
	ViewCount    int64   `json:"view_count"`
	LastActivity string  `json:"last_activity_at"`
	CreatedAt    string  `json:"created_at"`
	UpdatedAt    string  `json:"updated_at"`
}

type Reply struct {
	ID        string  `json:"id"`
	ThreadID  string  `json:"thread_id"`
	ParentID  *string `json:"parent_reply_id"`
	AuthorID  string  `json:"author_id"`
	Body      string  `json:"body"`
	VoteScore int64   `json:"vote_score"`
	Deleted   bool    `json:"is_deleted"`
	CreatedAt string  `json:"created_at"`
	UpdatedAt string  `json:"updated_at"`
}

type NewThread struct {
	Title      string  `json:"title"`
	Body       string  `json:"body"`
	CategoryID *string `json:"category_id"`
}

type UpdateThread struct {
	Title      *string                        `json:"title"`
	Body       *string                        `json:"body"`
	CategoryID resourcewire.Optional[*string] `json:"category_id"`
	Status     *Status                        `json:"status"`
	Pinned     *bool                          `json:"is_pinned"`
}

type NewReply struct {
	Body     string  `json:"body"`
	ParentID *string `json:"parent_reply_id"`
}

type Query struct {
	CategoryID  string
	Status      Status
	Sort        string
	Page, Limit int
}

type Page struct {
	Data  []Thread `json:"data"`
	Total int64    `json:"total"`
}

type Target string

const (
	ThreadVote Target = "thread"
	ReplyVote  Target = "reply"
)

type Vote struct {
	Score int64 `json:"score"`
}
