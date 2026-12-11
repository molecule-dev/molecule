// Package message provides participant-scoped direct messages and unread counts.
package message

import "errors"

var (
	ErrUnauthorized = errors.New("message: authentication required")
	ErrParticipant  = errors.New("message: actor is not a participant")
	ErrThread       = errors.New("message: conversation not found")
	ErrMessage      = errors.New("message: message not found")
	ErrSelf         = errors.New("message: cannot message the same participant")
	ErrInput        = errors.New("message: invalid message input")
)

const SentEvent = "message:sent"
const ReadEvent = "message:read"

type Thread struct {
	ID            string  `json:"id"`
	ParticipantA  string  `json:"participantAId"`
	ParticipantB  string  `json:"participantBId"`
	LastMessageAt *string `json:"lastMessageAt"`
	UnreadA       int64   `json:"unreadCountA"`
	UnreadB       int64   `json:"unreadCountB"`
	CreatedAt     string  `json:"createdAt"`
	UpdatedAt     string  `json:"updatedAt"`
}

type Attachment struct {
	URL  string `json:"url"`
	MIME string `json:"mime"`
}

type Message struct {
	ID          string       `json:"id"`
	ThreadID    string       `json:"threadId"`
	SenderID    string       `json:"senderId"`
	Body        string       `json:"body"`
	Attachments []Attachment `json:"attachments"`
	CreatedAt   string       `json:"createdAt"`
	EditedAt    *string      `json:"editedAt"`
	DeletedAt   *string      `json:"deletedAt"`
}

type ThreadPage struct {
	Data   []Thread `json:"data"`
	Limit  int      `json:"limit"`
	Offset int      `json:"offset"`
}

type MessagePage struct {
	Data  []Message `json:"data"`
	Limit int       `json:"limit"`
}

type ReadNotice struct {
	ThreadID string `json:"threadId"`
	ReaderID string `json:"readerId"`
	ReadAt   string `json:"readAt"`
}

const roomPrefix = "thread:"

func Room(threadID string) string { return roomPrefix + threadID }
