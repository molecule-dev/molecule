// Package notification defines request contracts for the notification inbox.
package notification

import (
	"encoding/json"
	"errors"
	"math"
	"net/url"
	"strings"

	center "github.com/molecule-dev/molecule/go/core/notificationcenter"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type Notification = center.Notification
type Create = center.Create
type Preferences = center.Preferences
type Query = center.Query
type Page = center.Page

var ErrInvalidPreferences = errors.New("Invalid notification preferences")

// ListQuery decodes pagination and optional read and type filters for an inbox.
func ListQuery(values url.Values) Query {
	query := Query{Type: strings.Join(values["type"], ",")}
	if limit, ok := numericFilter(values["limit"]); ok {
		query.Limit = int(min(500, max(1, math.Trunc(limit))))
	}
	if offset, ok := numericFilter(values["offset"]); ok {
		query.Offset = int(min(float64(math.MaxInt/2), max(0, math.Trunc(offset))))
	}
	if raw, exists := values["read"]; exists {
		read := len(raw) == 1 && raw[0] == "true"
		query.Read = &read
	}
	return query
}

func numericFilter(values []string) (float64, bool) {
	if len(values) != 1 || values[0] == "" {
		return 0, false
	}
	value := validation.QueryNumber(values[0])
	return value, !math.IsNaN(value) && !math.IsInf(value, 0)
}

// ParsePreferences validates the optional channel toggles in a preferences patch.
func ParsePreferences(body map[string]json.RawMessage) (center.PreferencesPatch, error) {
	var patch center.PreferencesPatch
	if body == nil {
		return patch, ErrInvalidPreferences
	}
	for field, target := range map[string]**bool{"email": &patch.Email, "push": &patch.Push, "sms": &patch.SMS} {
		if value, present := body[field]; present && (json.Unmarshal(value, target) != nil || *target == nil) {
			return center.PreferencesPatch{}, ErrInvalidPreferences
		}
	}
	if value, present := body["channels"]; present {
		var channels map[string]*bool
		if json.Unmarshal(value, &channels) != nil || channels == nil {
			return center.PreferencesPatch{}, ErrInvalidPreferences
		}
		patch.Channels = make(map[string]bool, len(channels))
		for channel, enabled := range channels {
			if enabled == nil {
				return center.PreferencesPatch{}, ErrInvalidPreferences
			}
			patch.Channels[channel] = *enabled
		}
	}
	return patch, nil
}
