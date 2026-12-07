// Package readings stores and queries private sensor readings.
package readings

import (
	"context"
	"errors"
	"math"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const table = "readings"
const MaxBulk = 10_000

var ErrOwner = errors.New("readings: owner is required")
var ErrUnsupported = errors.New("readings: database must support chronological grouping")

type InputError struct{ Field string }

func (*InputError) Error() string { return "readings: invalid input" }

type Granularity string

const (
	Raw         Granularity = "raw"
	FiveMinutes Granularity = "5min"
	Hour        Granularity = "hour"
	Day         Granularity = "day"
)

func (g Granularity) seconds() int {
	switch g {
	case FiveMinutes:
		return 300
	case Hour:
		return 3600
	case Day:
		return 86400
	default:
		return 0
	}
}

type Input struct {
	SensorID   string                                `json:"sensor_id"`
	Metric     string                                `json:"metric"`
	Value      *float64                              `json:"value"`
	Unit       *string                               `json:"unit"`
	RecordedAt resourcewire.Optional[*string]        `json:"recorded_at"`
	Metadata   resourcewire.Optional[map[string]any] `json:"metadata"`
}

type Row struct {
	ID      string `json:"id"`
	OwnerID string `json:"owner_id"`
	Point
	Metadata map[string]any `json:"metadata"`
}

type Point struct {
	RecordedAt string  `json:"recorded_at"`
	Value      float64 `json:"value"`
	Metric     string  `json:"metric"`
	SensorID   string  `json:"sensor_id"`
	Unit       *string `json:"unit"`
}

type Aggregate struct {
	BucketAt string  `json:"bucket_at"`
	Metric   string  `json:"metric"`
	SensorID string  `json:"sensor_id"`
	Min      float64 `json:"min"`
	Max      float64 `json:"max"`
	Average  float64 `json:"avg"`
	Sum      float64 `json:"sum"`
	Count    int64   `json:"count"`
}

type Query struct {
	SensorID, Metric, From, To string
	Limit                      int
	Granularity                Granularity
}

type Service struct {
	store   database.TransactionalDataStore
	pool    database.Pool
	buckets database.TimeBucketSQL
	clock   func() time.Time
}

func New(store database.TransactionalDataStore, pool database.Pool, clock func() time.Time) (*Service, error) {
	buckets, ok := pool.(database.TimeBucketSQL)
	if !ok || store == nil {
		return nil, ErrUnsupported
	}
	if clock == nil {
		clock = time.Now
	}
	return &Service{store, pool, buckets, clock}, nil
}

func validText(value string, length int) bool {
	return !strings.ContainsRune(value, 0) && len(utf16.Encode([]rune(value))) <= length
}

func timestamp(value, field string) (time.Time, error) {
	date, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		date, err = time.Parse(time.DateOnly, value)
	}
	if err != nil || date.UTC().Year() < 1 || date.UTC().Year() >= 10000 {
		return time.Time{}, &InputError{Field: field}
	}
	return date.UTC().Truncate(time.Millisecond), nil
}

func prepare(owner string, input Input, now time.Time) (database.Record, error) {
	if input.SensorID == "" || !validText(input.SensorID, 120) {
		return nil, &InputError{Field: "sensor_id"}
	}
	if input.Metric == "" || !validText(input.Metric, 80) {
		return nil, &InputError{Field: "metric"}
	}
	if input.Value == nil || math.IsNaN(*input.Value) || math.IsInf(*input.Value, 0) {
		return nil, &InputError{Field: "value"}
	}
	if input.Unit != nil && !validText(*input.Unit, 40) {
		return nil, &InputError{Field: "unit"}
	}
	if input.RecordedAt.Set || input.RecordedAt.Value != nil {
		if input.RecordedAt.Value == nil {
			return nil, &InputError{Field: "recorded_at"}
		}
		var err error
		now, err = timestamp(*input.RecordedAt.Value, "recorded_at")
		if err != nil {
			return nil, err
		}
	}
	if input.Metadata.Set && input.Metadata.Value == nil {
		return nil, &InputError{Field: "metadata"}
	}
	metadata, err := resourcewire.JSONText(input.Metadata.Value, input.Metadata.Value == nil)
	if err != nil {
		return nil, &InputError{Field: "metadata"}
	}
	return database.Record{"id": uuid.New(), "owner_id": owner, "sensor_id": input.SensorID, "metric": input.Metric,
		"value": *input.Value, "unit": input.Unit, "recorded_at": now, "metadata": metadata}, nil
}

func (s *Service) Ingest(ctx context.Context, owner string, input Input) (Row, error) {
	if !uuid.Valid(owner) {
		return Row{}, ErrOwner
	}
	values, err := prepare(owner, input, s.clock().UTC())
	if err != nil {
		return Row{}, err
	}
	created, err := s.store.Create(ctx, table, values)
	if err != nil {
		return Row{}, err
	}
	metadata, err := resourcewire.DecodeJSON[map[string]any](created.Data["metadata"])
	if err != nil {
		return Row{}, err
	}
	return Row{ID: resourcewire.ID(created.Data["id"]), OwnerID: owner, Point: pointFromRow(created.Data), Metadata: metadata}, nil
}

func (s *Service) IngestBulk(ctx context.Context, owner string, inputs []Input) (int, error) {
	if !uuid.Valid(owner) {
		return 0, ErrOwner
	}
	if len(inputs) == 0 || len(inputs) > MaxBulk {
		return 0, &InputError{Field: "readings"}
	}
	now := s.clock().UTC()
	batch := make([]database.Record, 0, len(inputs))
	for _, input := range inputs {
		value, err := prepare(owner, input, now)
		if err != nil {
			return 0, err
		}
		batch = append(batch, value)
	}
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		for _, input := range batch {
			if _, err := tx.Create(ctx, table, input); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return len(batch), nil
}

func (s *Service) Count(ctx context.Context, owner string) (int64, error) {
	where, err := filters(owner, Query{})
	if err != nil {
		return 0, err
	}
	return s.store.Count(ctx, table, where)
}

func stringField(row database.Record, key string) string {
	value, _ := row[key].(string)
	return value
}

func number(value any) float64 {
	switch value := value.(type) {
	case float64:
		return value
	case int64:
		return float64(value)
	case int32:
		return float64(value)
	default:
		return 0
	}
}

func pointFromRow(row database.Record) Point {
	return Point{RecordedAt: resourcewire.Time(row["recorded_at"]), Value: number(row["value"]), Metric: stringField(row, "metric"),
		SensorID: stringField(row, "sensor_id"), Unit: resourcewire.OptionalString(row["unit"])}
}
