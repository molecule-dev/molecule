// Package reporting defines aggregate reports, time series and delivery schedules.
package reporting

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "reporting"

var ErrUnbonded = errors.New("reporting provider is not configured")

type AggregateFunction string

const (
	Count         AggregateFunction = "count"
	Sum           AggregateFunction = "sum"
	Average       AggregateFunction = "avg"
	Minimum       AggregateFunction = "min"
	Maximum       AggregateFunction = "max"
	CountDistinct AggregateFunction = "countDistinct"
)

type Measure struct {
	Field    string            `json:"field"`
	Function AggregateFunction `json:"function"`
	Alias    string            `json:"alias,omitempty"`
}

type FilterOperator string

const (
	Equal    FilterOperator = "eq"
	NotEqual FilterOperator = "neq"
	Greater  FilterOperator = "gt"
	AtLeast  FilterOperator = "gte"
	Less     FilterOperator = "lt"
	AtMost   FilterOperator = "lte"
	In       FilterOperator = "in"
	NotIn    FilterOperator = "notIn"
	Between  FilterOperator = "between"
	Like     FilterOperator = "like"
)

type Filter struct {
	Field    string         `json:"field"`
	Operator FilterOperator `json:"operator"`
	Value    any            `json:"value"`
}

type SortDirection string

const (
	Ascending  SortDirection = "asc"
	Descending SortDirection = "desc"
)

type OrderBy struct {
	Field     string        `json:"field"`
	Direction SortDirection `json:"direction"`
}

type Query interface{ reportQuery() }

type AggregateQuery struct {
	Table      string    `json:"table"`
	Measures   []Measure `json:"measures"`
	Dimensions []string  `json:"dimensions,omitempty"`
	Filters    []Filter  `json:"filters,omitempty"`
	Having     []Filter  `json:"having,omitempty"`
	OrderBy    []OrderBy `json:"orderBy,omitempty"`
	Limit      *int      `json:"limit,omitempty"`
}

func (AggregateQuery) reportQuery() {}

type AggregateResult struct {
	Rows  []database.Record `json:"rows"`
	Total int64             `json:"total"`
}

type TimeInterval string

const (
	Hour  TimeInterval = "hour"
	Day   TimeInterval = "day"
	Week  TimeInterval = "week"
	Month TimeInterval = "month"
	Year  TimeInterval = "year"
)

type TimeSeriesQuery struct {
	Table     string       `json:"table"`
	DateField string       `json:"dateField"`
	Interval  TimeInterval `json:"interval"`
	Measures  []Measure    `json:"measures"`
	Filters   []Filter     `json:"filters,omitempty"`
	StartDate *time.Time   `json:"startDate,omitempty"`
	EndDate   *time.Time   `json:"endDate,omitempty"`
}

func (TimeSeriesQuery) reportQuery() {}

type TimeSeriesPoint struct {
	Date   string             `json:"date"`
	Values map[string]float64 `json:"values"`
}

type TimeSeriesResult struct {
	Points   []TimeSeriesPoint `json:"points"`
	Interval TimeInterval      `json:"interval"`
}

type ExportFormat string

const (
	CSV  ExportFormat = "csv"
	JSON ExportFormat = "json"
	XLSX ExportFormat = "xlsx"
)

type ScheduledReport struct {
	Name       string       `json:"name"`
	Query      Query        `json:"query"`
	Format     ExportFormat `json:"format"`
	Schedule   string       `json:"schedule"`
	Recipients []string     `json:"recipients,omitempty"`
}

type Provider interface {
	Aggregate(context.Context, AggregateQuery) (AggregateResult, error)
	TimeSeries(context.Context, TimeSeriesQuery) (TimeSeriesResult, error)
	Export(context.Context, Query, ExportFormat) ([]byte, error)
	Schedule(context.Context, ScheduledReport) (string, error)
	CancelSchedule(context.Context, string) error
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func Aggregate(ctx context.Context, registry *bond.Registry, query AggregateQuery) (AggregateResult, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return AggregateResult{}, err
	}
	return provider.Aggregate(ctx, query)
}

func TimeSeries(ctx context.Context, registry *bond.Registry, query TimeSeriesQuery) (TimeSeriesResult, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return TimeSeriesResult{}, err
	}
	return provider.TimeSeries(ctx, query)
}

func Export(ctx context.Context, registry *bond.Registry, query Query, format ExportFormat) ([]byte, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Export(ctx, query, format)
}

func Schedule(ctx context.Context, registry *bond.Registry, report ScheduledReport) (string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return "", err
	}
	return provider.Schedule(ctx, report)
}

func CancelSchedule(ctx context.Context, registry *bond.Registry, id string) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.CancelSchedule(ctx, id)
}
