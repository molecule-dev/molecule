package rankscore

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"time"
)

var errTimestamp = errors.New("rank-score: invalid timestamp")

func epochMilliseconds(value time.Time) float64 {
	return float64(value.Unix())*1000 + float64(value.Nanosecond())/1e6
}

// ToEpochMilliseconds normalizes Go time, an ISO timestamp, or epoch milliseconds.
func ToEpochMilliseconds(value any) (float64, error) {
	var result float64
	switch typed := value.(type) {
	case time.Time:
		return float64(typed.UnixMilli()), nil
	case float64:
		result = typed
	case float32:
		result = float64(typed)
	case int:
		result = float64(typed)
	case int64:
		result = float64(typed)
	case json.Number:
		var err error
		result, err = typed.Float64()
		if err != nil {
			return 0, errTimestamp
		}
	case string:
		for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.999999999-0700", "2006-01-02T15:04:05.999999999", time.DateOnly} {
			instant, err := time.Parse(layout, typed)
			if err == nil {
				return float64(instant.UnixMilli()), nil
			}
		}
		return 0, errTimestamp
	default:
		return 0, errTimestamp
	}
	if !finite(result) {
		return 0, errTimestamp
	}
	return result, nil
}

func parseTimestamp(raw json.RawMessage) (time.Time, error) {
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return time.Time{}, nil
	}
	var value any
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		return time.Time{}, errTimestamp
	}
	milliseconds, err := ToEpochMilliseconds(value)
	if err != nil || math.Abs(milliseconds) > 8.64e15 {
		return time.Time{}, errTimestamp
	}
	seconds := math.Trunc(milliseconds / 1000)
	return time.Unix(int64(seconds), int64(math.Round((milliseconds-seconds*1000)*1e6))).UTC(), nil
}

func (i *Item) UnmarshalJSON(body []byte) error {
	var wire struct {
		Ups       float64         `json:"ups"`
		Downs     float64         `json:"downs"`
		CreatedAt json.RawMessage `json:"createdAt"`
	}
	if err := json.Unmarshal(body, &wire); err != nil {
		return err
	}
	created, err := parseTimestamp(wire.CreatedAt)
	if err != nil {
		return err
	}
	*i = Item{Ups: wire.Ups, Downs: wire.Downs, CreatedAt: created}
	return nil
}

func (c *Context) UnmarshalJSON(body []byte) error {
	var wire struct {
		Now     json.RawMessage `json:"now"`
		Gravity *float64        `json:"gravity"`
	}
	if err := json.Unmarshal(body, &wire); err != nil {
		return err
	}
	now, err := parseTimestamp(wire.Now)
	if err != nil {
		return err
	}
	*c = Context{Now: now, Gravity: wire.Gravity}
	return nil
}
