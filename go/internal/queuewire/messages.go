// Package queuewire validates and snapshots messages for providers.
package queuewire

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/queue"
)

var ErrClosed = errors.New("queue: handle is closed")

// ValidateName rejects empty names, control characters, and oversized identifiers.
func ValidateName(name string) error {
	if name == "" || len(name) > 256 || strings.IndexFunc(name, func(c rune) bool { return c <= ' ' || c == 127 }) >= 0 {
		return errors.New("queue: invalid queue name")
	}
	return nil
}

// Snapshot clones a valid JSON message before accepting it for delivery.
func Snapshot(message queue.Message, maxBytes int) (queue.Message, error) {
	if !json.Valid(message.Body) || message.Delay < 0 || message.Delay > 365*24*time.Hour {
		return queue.Message{}, errors.New("queue: invalid message or delay")
	}
	if len(message.ID) > 256 || len(message.GroupID) > 256 || len(message.DeduplicationID) > 256 {
		return queue.Message{}, errors.New("queue: message identifier is too long")
	}
	if maxBytes != 0 && len(message.Body) > maxBytes {
		return queue.Message{}, errors.New("queue: message exceeds the configured size limit")
	}
	message.Body = slices.Clone(message.Body)
	if message.Attributes != nil {
		encoded, err := json.Marshal(message.Attributes)
		if err != nil {
			return queue.Message{}, errors.New("queue: non-JSON message attributes")
		}
		if maxBytes != 0 && len(encoded) > maxBytes-len(message.Body) {
			return queue.Message{}, errors.New("queue: message exceeds the configured size limit")
		}
		message.Attributes = nil
		if err = json.Unmarshal(encoded, &message.Attributes); err != nil {
			return queue.Message{}, err
		}
	}
	return message, nil
}
