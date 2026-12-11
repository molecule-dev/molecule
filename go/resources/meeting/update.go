package meeting

import (
	"math"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

func (input Update) values() (database.Record, error) {
	values := database.Record{}
	if input.Title.Set {
		if input.Title.Value == nil || !nonempty(*input.Title.Value, 255) {
			return nil, ErrInput
		}
		values["title"] = *input.Title.Value
	}
	if input.Status.Set {
		if input.Status.Value == nil || !input.Status.Value.Valid() {
			return nil, ErrInput
		}
		values["status"] = *input.Status.Value
	}
	if input.Attendees.Set {
		if input.Attendees.Value == nil {
			return nil, ErrInput
		}
		encoded, err := attendeesJSON(*input.Attendees.Value)
		if err != nil {
			return nil, err
		}
		values["attendees"] = encoded
	}
	for name, optional := range map[string]resourcewire.Optional[*string]{
		"scheduled_at": input.ScheduledAt, "started_at": input.StartedAt, "ended_at": input.EndedAt,
	} {
		if optional.Set {
			date, err := timestamp(optional.Value)
			if err != nil {
				return nil, err
			}
			values[name] = date
		}
	}
	for name, optional := range map[string]resourcewire.Optional[*string]{
		"description": input.Description, "recording_url": input.RecordingURL, "transcript": input.Transcript, "summary": input.Summary,
	} {
		if !optional.Set {
			continue
		}
		if optional.Value != nil && (name == "description" && !bounded(*optional.Value, 2000) ||
			name == "recording_url" && !safeRecording(*optional.Value) || !bounded(*optional.Value, 2<<20)) {
			return nil, ErrInput
		}
		values[name] = optional.Value
	}
	return values, nil
}

func setDuration(row, values database.Record) error {
	lookup := func(key string) (*time.Time, error) {
		if value, updated := values[key]; updated {
			date, _ := value.(*time.Time)
			return date, nil
		}
		return timestamp(resourcewire.OptionalTime(row[key]))
	}
	start, err := lookup("started_at")
	if err != nil {
		return err
	}
	end, err := lookup("ended_at")
	if err != nil {
		return err
	}
	// Retain the last measured duration until the meeting has a valid new interval.
	if start == nil || end == nil || !end.After(*start) {
		return nil
	}
	seconds := math.Round(end.Sub(*start).Seconds())
	if seconds > math.MaxInt32 {
		return ErrInput
	}
	values["duration_seconds"] = int64(seconds)
	return nil
}
