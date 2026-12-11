// Package medication stores private medication schedules and dose logs.
package medication

import (
	"errors"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

var ErrNotFound = errors.New("medication: schedule not found")
var ErrOwner = errors.New("medication: owner is required")

type InputError struct{ Field string }

func (*InputError) Error() string { return "medication: invalid input" }

type Frequency string
type Status string

const (
	Once            Frequency = "once"
	Daily           Frequency = "daily"
	TwiceDaily      Frequency = "twice_daily"
	ThreeTimesDaily Frequency = "three_times_daily"
	FourTimesDaily  Frequency = "four_times_daily"
	AsNeeded        Frequency = "as_needed"
	Weekly          Frequency = "weekly"
	Custom          Frequency = "custom"

	Taken   Status = "taken"
	Skipped Status = "skipped"
	Late    Status = "late"
	Missed  Status = "missed"
)

type Medication struct {
	ID          string    `json:"id"`
	OwnerID     string    `json:"owner_id"`
	Name        string    `json:"name"`
	GenericName *string   `json:"generic_name"`
	Dosage      string    `json:"dosage"`
	Unit        *string   `json:"unit"`
	Frequency   Frequency `json:"frequency"`
	TimesOfDay  []string  `json:"times_of_day"`
	StartDate   *string   `json:"start_date"`
	EndDate     *string   `json:"end_date"`
	Notes       *string   `json:"notes"`
	IsActive    bool      `json:"is_active"`
	CreatedAt   string    `json:"created_at"`
	UpdatedAt   string    `json:"updated_at"`
}

type Log struct {
	ID           string  `json:"id"`
	MedicationID string  `json:"medication_id"`
	OwnerID      string  `json:"owner_id"`
	TakenAt      string  `json:"taken_at"`
	Status       Status  `json:"status"`
	Notes        *string `json:"notes"`
	CreatedAt    string  `json:"created_at"`
}

type Input struct {
	Name        resourcewire.Optional[*string]    `json:"name"`
	GenericName resourcewire.Optional[*string]    `json:"generic_name"`
	Dosage      resourcewire.Optional[*string]    `json:"dosage"`
	Unit        resourcewire.Optional[*string]    `json:"unit"`
	Frequency   resourcewire.Optional[*Frequency] `json:"frequency"`
	TimesOfDay  resourcewire.Optional[[]string]   `json:"times_of_day"`
	StartDate   resourcewire.Optional[*string]    `json:"start_date"`
	EndDate     resourcewire.Optional[*string]    `json:"end_date"`
	Notes       resourcewire.Optional[*string]    `json:"notes"`
	IsActive    resourcewire.Optional[*bool]      `json:"is_active"`
}

type LogInput struct {
	TakenAt resourcewire.Optional[*string] `json:"taken_at"`
	Status  resourcewire.Optional[*Status] `json:"status"`
	Notes   *string                        `json:"notes"`
}

type Window struct {
	From, To string
	Limit    int
}

type Adherence struct {
	Taken int64   `json:"taken"`
	Total int64   `json:"total"`
	Rate  float64 `json:"rate"`
}

var medicationFrequencies = []string{string(Once), string(Daily), string(TwiceDaily), string(ThreeTimesDaily),
	string(FourTimesDaily), string(AsNeeded), string(Weekly), string(Custom)}

var logStatuses = []string{string(Taken), string(Skipped), string(Late), string(Missed)}

func validFrequency(f Frequency) bool { return slices.Contains(medicationFrequencies, string(f)) }

func validStatus(s Status) bool { return slices.Contains(logStatuses, string(s)) }

func validText(value string, limit int) bool {
	return utf8.RuneCountInString(value) <= limit && !strings.ContainsRune(value, 0)
}

func timestamp(value, field string) (time.Time, error) {
	point, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		point, err = time.Parse(time.DateOnly, value)
	}
	if err != nil || point.UTC().Year() < 1 || point.UTC().Year() >= 10000 {
		return time.Time{}, &InputError{Field: field}
	}
	return point.UTC().Truncate(time.Millisecond), nil
}
