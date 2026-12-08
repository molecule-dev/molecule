// Package resourcewire renders common database values for resource responses.
package resourcewire

import (
	"time"

	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// ID formats a driver UUID for JSON responses.
func ID(value any) string {
	switch id := value.(type) {
	case [16]byte:
		return uuid.Format(id)
	case string:
		return id
	default:
		return ""
	}
}

// Time renders a database timestamp as a JavaScript-compatible ISO string.
func Time(value any) string {
	switch date := value.(type) {
	case time.Time:
		return date.UTC().Format("2006-01-02T15:04:05.000Z")
	case *time.Time:
		if date == nil {
			return ""
		}
		return Time(*date)
	case string:
		if parsed, err := time.Parse(time.RFC3339Nano, date); err == nil {
			return parsed.UTC().Format("2006-01-02T15:04:05.000Z")
		}
		return date
	default:
		return ""
	}
}

// Bool normalizes SQLite and PostgreSQL boolean columns.
func Bool(value any) bool {
	switch value := value.(type) {
	case bool:
		return value
	case int64:
		return value != 0
	default:
		return false
	}
}

func OptionalID(value any) *string {
	if id := ID(value); id != "" {
		return &id
	}
	return nil
}

func OptionalTime(value any) *string {
	if timestamp := Time(value); timestamp != "" {
		return &timestamp
	}
	return nil
}

func OptionalString(value any) *string {
	if text, ok := value.(string); ok {
		return &text
	}
	return nil
}
