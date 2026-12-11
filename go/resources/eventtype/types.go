// Package eventtype stores bookable event types and recurring availability.
package eventtype

import (
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

var (
	ErrNotFound = errors.New("event type: not found")
	ErrInput    = errors.New("event type: invalid input")
	ErrSlug     = errors.New("event type: slug already exists")
	slugPattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$`)
)

type LocationKind string

const (
	Video    LocationKind = "video"
	Phone    LocationKind = "phone"
	InPerson LocationKind = "in_person"
	Custom   LocationKind = "custom"
)

// Valid reports whether the location kind is usable by an event type.
func (kind LocationKind) Valid() bool {
	switch kind {
	case Video, Phone, InPerson, Custom:
		return true
	default:
		return false
	}
}

type Event struct {
	ID                   string          `json:"id"`
	OwnerID              string          `json:"owner_id"`
	Name                 string          `json:"name"`
	Slug                 string          `json:"slug"`
	Description          *string         `json:"description"`
	DurationMinutes      int             `json:"duration_minutes"`
	LocationKind         LocationKind    `json:"location_kind"`
	LocationValue        json.RawMessage `json:"location_value"`
	BufferBeforeMinutes  int             `json:"buffer_before_minutes"`
	BufferAfterMinutes   int             `json:"buffer_after_minutes"`
	MinNoticeMinutes     int             `json:"min_notice_minutes"`
	MaxPerDay            *int            `json:"max_per_day"`
	RequiresConfirmation bool            `json:"requires_confirmation"`
	Color                *string         `json:"color"`
	IsActive             bool            `json:"is_active"`
	Position             int             `json:"position"`
	CreatedAt            string          `json:"created_at"`
	UpdatedAt            string          `json:"updated_at"`
}

type Input struct {
	Name                 resourcewire.Optional[*string]       `json:"name"`
	Slug                 resourcewire.Optional[*string]       `json:"slug"`
	Description          resourcewire.Optional[*string]       `json:"description"`
	DurationMinutes      resourcewire.Optional[*int]          `json:"duration_minutes"`
	LocationKind         resourcewire.Optional[*LocationKind] `json:"location_kind"`
	LocationValue        json.RawMessage                      `json:"location_value"`
	BufferBeforeMinutes  resourcewire.Optional[*int]          `json:"buffer_before_minutes"`
	BufferAfterMinutes   resourcewire.Optional[*int]          `json:"buffer_after_minutes"`
	MinNoticeMinutes     resourcewire.Optional[*int]          `json:"min_notice_minutes"`
	MaxPerDay            resourcewire.Optional[*int]          `json:"max_per_day"`
	RequiresConfirmation resourcewire.Optional[*bool]         `json:"requires_confirmation"`
	Color                resourcewire.Optional[*string]       `json:"color"`
	IsActive             resourcewire.Optional[*bool]         `json:"is_active"`
	Position             resourcewire.Optional[*int]          `json:"position"`
}

type RuleInput struct {
	DayOfWeek   int    `json:"day_of_week"`
	StartMinute int    `json:"start_minute"`
	EndMinute   int    `json:"end_minute"`
	Timezone    string `json:"timezone"`
}

type Rule struct {
	RuleInput
	ID        string `json:"id"`
	UserID    string `json:"user_id"`
	CreatedAt string `json:"created_at"`
}

type Slot struct {
	Start     string `json:"start"`
	End       string `json:"end"`
	Available bool   `json:"available"`
}

type Availability struct {
	Slots           []Slot `json:"slots"`
	DurationMinutes int    `json:"duration_minutes"`
}

// ValidSlug reports whether a slug uses lowercase kebab-case and fits the route contract.
func ValidSlug(value string) bool { return len(value) <= 80 && slugPattern.MatchString(value) }

func validText(value string, limit int) bool {
	return utf8.RuneCountInString(value) <= limit && !strings.ContainsRune(value, 0)
}

func (input Input) values(creating bool) (database.Record, error) {
	values := database.Record{}
	if creating || input.Name.Set {
		if input.Name.Value == nil || *input.Name.Value == "" || !validText(*input.Name.Value, 120) {
			return nil, ErrInput
		}
		values["name"] = *input.Name.Value
	}
	if creating || input.Slug.Set {
		if input.Slug.Value == nil || !ValidSlug(*input.Slug.Value) {
			return nil, ErrInput
		}
		values["slug"] = *input.Slug.Value
	}
	if input.LocationKind.Set {
		if input.LocationKind.Value == nil || !input.LocationKind.Value.Valid() {
			return nil, ErrInput
		}
		values["location_kind"] = *input.LocationKind.Value
	}
	if len(input.LocationValue) > 0 {
		if !json.Valid(input.LocationValue) {
			return nil, ErrInput
		}
		if string(input.LocationValue) == "null" {
			values["location_value"] = nil
		} else {
			values["location_value"] = string(input.LocationValue)
		}
	}
	for _, entry := range []struct {
		name  string
		field resourcewire.Optional[*string]
		limit int
	}{{"description", input.Description, 2000}, {"color", input.Color, 40}} {
		if entry.field.Set {
			if entry.field.Value != nil && !validText(*entry.field.Value, entry.limit) {
				return nil, ErrInput
			}
			values[entry.name] = entry.field.Value
		}
	}
	for _, entry := range []struct {
		name      string
		field     resourcewire.Optional[*int]
		low, high int
		nullable  bool
	}{{"duration_minutes", input.DurationMinutes, 5, 480, false}, {"buffer_before_minutes", input.BufferBeforeMinutes, 0, 240, false},
		{"buffer_after_minutes", input.BufferAfterMinutes, 0, 240, false}, {"min_notice_minutes", input.MinNoticeMinutes, 0, 10080, false},
		{"max_per_day", input.MaxPerDay, 1, 100, true}, {"position", input.Position, math.MinInt32, math.MaxInt32, false}} {
		if !entry.field.Set {
			continue
		}
		if entry.field.Value == nil {
			if !entry.nullable {
				return nil, ErrInput
			}
			values[entry.name] = nil
		} else if value := *entry.field.Value; value < entry.low || value > entry.high {
			return nil, ErrInput
		} else {
			values[entry.name] = value
		}
	}
	for key, optional := range map[string]resourcewire.Optional[*bool]{"requires_confirmation": input.RequiresConfirmation, "is_active": input.IsActive} {
		if optional.Set {
			if optional.Value == nil {
				return nil, ErrInput
			}
			values[key] = *optional.Value
		}
	}
	return values, nil
}

func integer(value any) int {
	switch raw := value.(type) {
	case int64:
		return int(raw)
	case int32:
		return int(raw)
	case int16:
		return int(raw)
	case int:
		return raw
	default:
		return 0
	}
}

func fromRow(row database.Record) (Event, error) {
	name, _ := row["name"].(string)
	slug, _ := row["slug"].(string)
	kind, _ := row["location_kind"].(string)
	out := Event{ID: resourcewire.ID(row["id"]), OwnerID: resourcewire.ID(row["owner_id"]), Name: name, Slug: slug,
		Description: resourcewire.OptionalString(row["description"]), DurationMinutes: integer(row["duration_minutes"]),
		LocationKind: LocationKind(kind), BufferBeforeMinutes: integer(row["buffer_before_minutes"]),
		BufferAfterMinutes: integer(row["buffer_after_minutes"]), MinNoticeMinutes: integer(row["min_notice_minutes"]),
		RequiresConfirmation: resourcewire.Bool(row["requires_confirmation"]), Color: resourcewire.OptionalString(row["color"]),
		IsActive: resourcewire.Bool(row["is_active"]), Position: integer(row["position"]),
		CreatedAt: resourcewire.Time(row["created_at"]), UpdatedAt: resourcewire.Time(row["updated_at"])}
	if value := row["max_per_day"]; value != nil {
		maximum := integer(value)
		out.MaxPerDay = &maximum
	}
	if raw := row["location_value"]; raw != nil {
		var err error
		out.LocationValue, err = resourcewire.RawJSON(raw)
		if err != nil {
			return Event{}, err
		}
	}
	return out, nil
}

func ruleFromRow(row database.Record) Rule {
	zone, _ := row["timezone"].(string)
	return Rule{RuleInput: RuleInput{DayOfWeek: integer(row["day_of_week"]), StartMinute: integer(row["start_minute"]),
		EndMinute: integer(row["end_minute"]), Timezone: zone}, ID: resourcewire.ID(row["id"]), UserID: resourcewire.ID(row["user_id"]),
		CreatedAt: resourcewire.Time(row["created_at"])}
}
