// Package wearable defines wearable data and per-user OAuth connections.
package wearable

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "wearable"

var (
	ErrUnbonded      = errors.New("wearable provider is not configured")
	ErrNotConnected  = errors.New("wearable account is not connected")
	ErrDate          = errors.New("wearable: invalid calendar day or date range")
	ErrCredentials   = errors.New("wearable: credentials could not be loaded or saved")
	ErrAuthorization = errors.New("wearable: authorization could not be completed")
)

type Date string

func (date Date) Parse() (time.Time, error) {
	parsed, err := time.Parse(time.DateOnly, string(date))
	if err != nil || parsed.Format(time.DateOnly) != string(date) {
		return time.Time{}, ErrDate
	}
	return parsed, nil
}

type DateRange struct {
	Start Date `json:"start"`
	End   Date `json:"end"`
}

func (date DateRange) Parse() (time.Time, time.Time, error) {
	start, err := date.Start.Parse()
	if err != nil {
		return time.Time{}, time.Time{}, err
	}
	end, err := date.End.Parse()
	if err != nil || end.Before(start) {
		return time.Time{}, time.Time{}, ErrDate
	}
	return start, end, nil
}

type Connection struct {
	UserID            string   `json:"userId"`
	ProviderAccountID string   `json:"providerAccountId"`
	AccessToken       string   `json:"accessToken"`
	RefreshToken      string   `json:"refreshToken"`
	ExpiresAt         *int64   `json:"expiresAt,omitempty"`
	Scopes            []string `json:"scopes,omitempty"`
	ConnectedAt       int64    `json:"connectedAt"`
}

func (Connection) String() string   { return "wearable credentials" }
func (Connection) GoString() string { return "wearable credentials" }

// CredentialsStore stores tokens securely under both user and provider keys.
// Implementations are responsible for encryption and authorization at rest.
type CredentialsStore interface {
	Read(context.Context, string, string) (*Connection, error)
	Write(context.Context, string, Connection) error
	Remove(context.Context, string, string) error
}

type DailyActivity struct {
	Date             Date     `json:"date"`
	Steps            float64  `json:"steps"`
	DistanceMeters   float64  `json:"distanceMeters"`
	CaloriesOut      float64  `json:"caloriesOut"`
	ActiveMinutes    float64  `json:"activeMinutes"`
	Floors           *float64 `json:"floors,omitempty"`
	ElevationMeters  *float64 `json:"elevationMeters,omitempty"`
	RestingHeartRate *float64 `json:"restingHeartRate,omitempty"`
}

type SleepStage string

const (
	Awake    SleepStage = "awake"
	Light    SleepStage = "light"
	Deep     SleepStage = "deep"
	REM      SleepStage = "rem"
	Restless SleepStage = "restless"
	Asleep   SleepStage = "asleep"
	Unknown  SleepStage = "unknown"
)

type SleepStageSegment struct {
	Stage           SleepStage `json:"stage"`
	Start           string     `json:"start"`
	End             string     `json:"end"`
	DurationSeconds float64    `json:"durationSeconds"`
}

type SleepStageSummary struct {
	AwakeMinutes    *float64 `json:"awakeMinutes,omitempty"`
	LightMinutes    *float64 `json:"lightMinutes,omitempty"`
	DeepMinutes     *float64 `json:"deepMinutes,omitempty"`
	REMMinutes      *float64 `json:"remMinutes,omitempty"`
	RestlessMinutes *float64 `json:"restlessMinutes,omitempty"`
}

type SleepSession struct {
	ID                string              `json:"id"`
	Date              Date                `json:"date"`
	Start             string              `json:"start"`
	End               string              `json:"end"`
	TimeInBedMinutes  float64             `json:"timeInBedMinutes"`
	TimeAsleepMinutes float64             `json:"timeAsleepMinutes"`
	Efficiency        *float64            `json:"efficiency,omitempty"`
	IsMainSleep       bool                `json:"isMainSleep"`
	StageSummary      *SleepStageSummary  `json:"stageSummary,omitempty"`
	Segments          []SleepStageSegment `json:"segments,omitempty"`
}

type HeartRateZone struct {
	Name        string   `json:"name"`
	MinBPM      float64  `json:"minBpm"`
	MaxBPM      float64  `json:"maxBpm"`
	Minutes     float64  `json:"minutes"`
	CaloriesOut *float64 `json:"caloriesOut,omitempty"`
}

type HeartRateSummary struct {
	Date             Date            `json:"date"`
	RestingHeartRate *float64        `json:"restingHeartRate,omitempty"`
	Zones            []HeartRateZone `json:"zones,omitempty"`
}

type WeightEntry struct {
	RecordedAt     string   `json:"recordedAt"`
	Date           Date     `json:"date"`
	WeightKG       float64  `json:"weightKg"`
	BodyFatPercent *float64 `json:"bodyFatPercent,omitempty"`
	BMI            *float64 `json:"bmi,omitempty"`
	ID             string   `json:"id,omitempty"`
}

type Provider interface {
	Name() string
	GetDailyActivity(context.Context, string, Date) (DailyActivity, error)
	GetDailySleep(context.Context, string, Date) ([]SleepSession, error)
	GetDailyHeartRate(context.Context, string, Date) (HeartRateSummary, error)
	GetWeight(context.Context, string, DateRange) ([]WeightEntry, error)
	Connect(context.Context, string, string) (Connection, error)
	RefreshConnection(context.Context, string) (Connection, error)
	Disconnect(context.Context, string) error
}

func SetProvider(registry *bond.Registry, name string, provider Provider) error {
	return bond.ReplaceNamed(registry, Category, name, provider)
}

func OptionalProvider(registry *bond.Registry, name string) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.GetNamed[Provider](registry, Category, name)
}

func GetProvider(registry *bond.Registry, name string) (Provider, error) {
	if provider, ok := OptionalProvider(registry, name); ok {
		return provider, nil
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry, name string) bool {
	_, ok := OptionalProvider(registry, name)
	return ok
}

func ListProviders(registry *bond.Registry) ([]bond.NamedProvider[Provider], error) {
	if registry == nil {
		return []bond.NamedProvider[Provider]{}, nil
	}
	return bond.NamedList[Provider](registry, Category)
}
