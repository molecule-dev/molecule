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
	case string:
		if parsed, err := time.Parse(time.RFC3339Nano, date); err == nil {
			return parsed.UTC().Format("2006-01-02T15:04:05.000Z")
		}
		return date
	default:
		return ""
	}
}
