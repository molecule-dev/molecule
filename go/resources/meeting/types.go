// Package meeting stores private meetings and their action items.
package meeting

import (
	"errors"
	"net/mail"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

var (
	ErrNotFound = errors.New("meeting: meeting not found")
	ErrItem     = errors.New("meeting: action item not found")
	ErrInput    = errors.New("meeting: invalid input")
)

type Status string

const (
	Scheduled  Status = "scheduled"
	InProgress Status = "in_progress"
	Completed  Status = "completed"
	Cancelled  Status = "cancelled"
)

func (s Status) Valid() bool {
	switch s {
	case Scheduled, InProgress, Completed, Cancelled:
		return true
	default:
		return false
	}
}

type Attendee struct {
	Name  string `json:"name"`
	Email string `json:"email,omitempty"`
}

type Meeting struct {
	ID              string     `json:"id"`
	OwnerID         string     `json:"owner_id"`
	Title           string     `json:"title"`
	Description     *string    `json:"description"`
	Status          Status     `json:"status"`
	ScheduledAt     *string    `json:"scheduled_at"`
	StartedAt       *string    `json:"started_at"`
	EndedAt         *string    `json:"ended_at"`
	DurationSeconds int64      `json:"duration_seconds"`
	RecordingURL    *string    `json:"recording_url"`
	Transcript      *string    `json:"transcript"`
	Summary         *string    `json:"summary"`
	Attendees       []Attendee `json:"attendees"`
	CreatedAt       string     `json:"created_at"`
	UpdatedAt       string     `json:"updated_at"`
}

type ActionItem struct {
	ID            string  `json:"id"`
	MeetingID     string  `json:"meeting_id"`
	Description   string  `json:"description"`
	Assignee      *string `json:"assignee"`
	DueDate       *string `json:"due_date"`
	IsCompleted   bool    `json:"is_completed"`
	SourceExcerpt *string `json:"source_excerpt"`
	CreatedAt     string  `json:"created_at"`
	UpdatedAt     string  `json:"updated_at"`
}

type Create struct {
	Title       string     `json:"title"`
	Description *string    `json:"description"`
	ScheduledAt *string    `json:"scheduled_at"`
	Attendees   []Attendee `json:"attendees"`
}

type Update struct {
	Title        resourcewire.Optional[*string]     `json:"title"`
	Description  resourcewire.Optional[*string]     `json:"description"`
	Status       resourcewire.Optional[*Status]     `json:"status"`
	ScheduledAt  resourcewire.Optional[*string]     `json:"scheduled_at"`
	StartedAt    resourcewire.Optional[*string]     `json:"started_at"`
	EndedAt      resourcewire.Optional[*string]     `json:"ended_at"`
	RecordingURL resourcewire.Optional[*string]     `json:"recording_url"`
	Transcript   resourcewire.Optional[*string]     `json:"transcript"`
	Summary      resourcewire.Optional[*string]     `json:"summary"`
	Attendees    resourcewire.Optional[*[]Attendee] `json:"attendees"`
}

type ActionUpdate struct {
	Description   resourcewire.Optional[*string] `json:"description"`
	Assignee      resourcewire.Optional[*string] `json:"assignee"`
	DueDate       resourcewire.Optional[*string] `json:"due_date"`
	IsCompleted   resourcewire.Optional[*bool]   `json:"is_completed"`
	SourceExcerpt resourcewire.Optional[*string] `json:"source_excerpt"`
}

type Page struct {
	Data  []Meeting `json:"data"`
	Total int64     `json:"total"`
}

func bounded(value string, limit int) bool {
	return utf8.RuneCountInString(value) <= limit && !strings.ContainsRune(value, 0)
}

func nonempty(value string, limit int) bool {
	return strings.TrimSpace(value) != "" && bounded(value, limit)
}

func attendeesJSON(attendees []Attendee) (any, error) {
	if len(attendees) > 1000 {
		return nil, ErrInput
	}
	for _, entry := range attendees {
		if !nonempty(entry.Name, 2000) {
			return nil, ErrInput
		}
		if entry.Email != "" {
			parsed, err := mail.ParseAddress(entry.Email)
			if err != nil || parsed.Address != entry.Email {
				return nil, ErrInput
			}
		}
	}
	return resourcewire.JSONText(append([]Attendee{}, attendees...), false)
}

func timestamp(value *string) (*time.Time, error) {
	if value == nil {
		return nil, nil
	}
	date, err := parseDateTime(*value)
	if err != nil {
		return nil, err
	}
	utc := date.UTC()
	return &utc, nil
}

func parseDateTime(value string) (time.Time, error) {
	input := strings.TrimSpace(value)
	// Browser datetime-local controls omit an offset. Interpret them in UTC,
	// consistently with the default timestamp storage of the API.
	for _, format := range []string{time.RFC3339Nano, "2006-01-02 15:04:05.999999999Z07:00", "2006-01-02 15:04:05Z07:00", "2006-01-02T15:04:05",
		"2006-01-02T15:04", time.DateTime, "2006-01-02 15:04", time.DateOnly} {
		if date, err := time.Parse(format, input); err == nil {
			return date, nil
		}
	}
	return time.Time{}, ErrInput
}

func safeRecording(value string) bool {
	address, err := url.Parse(value)
	return err == nil && (address.Scheme == "https" || address.Scheme == "http") && address.User == nil && address.Hostname() != ""
}

func fromRow(row database.Record) (Meeting, error) {
	title, _ := row["title"].(string)
	status, _ := row["status"].(string)
	var duration int64
	switch seconds := row["duration_seconds"].(type) {
	case int64:
		duration = seconds
	case int32:
		duration = int64(seconds)
	case int:
		duration = int64(seconds)
	case float64:
		duration = int64(seconds)
	}
	attendees, err := resourcewire.DecodeJSON[[]Attendee](row["attendees"])
	if err != nil {
		return Meeting{}, err
	}
	return Meeting{ID: resourcewire.ID(row["id"]), OwnerID: resourcewire.ID(row["owner_id"]), Title: title, Status: Status(status),
		Description: resourcewire.OptionalString(row["description"]), ScheduledAt: resourcewire.OptionalTime(row["scheduled_at"]),
		StartedAt: resourcewire.OptionalTime(row["started_at"]), EndedAt: resourcewire.OptionalTime(row["ended_at"]), DurationSeconds: duration,
		RecordingURL: resourcewire.OptionalString(row["recording_url"]), Transcript: resourcewire.OptionalString(row["transcript"]),
		Summary: resourcewire.OptionalString(row["summary"]), Attendees: append([]Attendee{}, attendees...),
		CreatedAt: resourcewire.Time(row["created_at"]), UpdatedAt: resourcewire.Time(row["updated_at"])}, nil
}

func actionFromRow(row database.Record) ActionItem {
	desc, _ := row["description"].(string)
	due := resourcewire.OptionalTime(row["due_date"])
	if due != nil && len(*due) >= len(time.DateOnly) {
		date := (*due)[:len(time.DateOnly)]
		due = &date
	}
	return ActionItem{ID: resourcewire.ID(row["id"]), MeetingID: resourcewire.ID(row["meeting_id"]), Description: desc,
		Assignee: resourcewire.OptionalString(row["assignee"]), DueDate: due, IsCompleted: resourcewire.Bool(row["is_completed"]),
		SourceExcerpt: resourcewire.OptionalString(row["source_excerpt"]), CreatedAt: resourcewire.Time(row["created_at"]),
		UpdatedAt: resourcewire.Time(row["updated_at"])}
}
