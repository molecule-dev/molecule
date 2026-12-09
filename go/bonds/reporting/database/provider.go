// Package reportdb runs aggregate and scheduled reports over a SQL database.
package reportdb

import (
	"context"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/reporting"
	"github.com/molecule-dev/molecule/go/internal/sheetfmt"
)

const dateLayout = "2006-01-02T15:04:05.000Z"
const reportRowCeiling = 100_000

type Config struct {
	Pool database.Pool
	// AllowedTables names views or tables report definitions may read. Use
	// authorized views when callers can supply filters or dimensions.
	AllowedTables []string
	TablePrefix   string
	// MaxRows is the default aggregate limit when the query supplies no limit.
	// Aggregate queries and time series also have a hard 100,000-row ceiling.
	MaxRows int
}

type Provider struct {
	pool         database.Pool
	calendar     database.CalendarBucketSQL
	tables       map[string]string
	maxRows      int
	schedules    string
	scheduleName string
	initMu       sync.Mutex
	schemaReady  bool
}

var _ reporting.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	calendar, ok := config.Pool.(database.CalendarBucketSQL)
	if !ok {
		return nil, errors.New("reporting: a database with calendar buckets is required")
	}
	if len(config.AllowedTables) == 0 {
		return nil, errors.New("reporting: at least one allowed report table is required")
	}
	p := &Provider{pool: config.Pool, calendar: calendar, maxRows: config.MaxRows, tables: make(map[string]string, len(config.AllowedTables))}
	if p.maxRows == 0 {
		p.maxRows = 10_000
	}
	if p.maxRows < 0 || p.maxRows > reportRowCeiling {
		return nil, errors.New("reporting: row limit must be between 1 and 100000")
	}
	if config.TablePrefix == "" {
		config.TablePrefix = "_reporting_"
	}
	p.scheduleName = config.TablePrefix + "schedules"
	quoted, err := identifier(p.scheduleName)
	if err != nil {
		return nil, err
	}
	p.schedules = quoted
	for _, name := range config.AllowedTables {
		if name == p.scheduleName {
			return nil, errors.New("reporting: schedule storage cannot be a report source")
		}
		quoted, err := identifier(name)
		if err != nil {
			return nil, err
		}
		p.tables[name] = quoted
	}
	return p, nil
}

func (p *Provider) Aggregate(ctx context.Context, query reporting.AggregateQuery) (reporting.AggregateResult, error) {
	data, count, err := p.aggregateSQL(query)
	if err != nil {
		return reporting.AggregateResult{}, err
	}
	rows, _, err := p.records(ctx, data)
	if err != nil {
		return reporting.AggregateResult{}, err
	}
	totals, err := p.pool.Query(ctx, count.sql, count.args...)
	if err != nil {
		return reporting.AggregateResult{}, err
	}
	if len(totals.Values) != 1 || len(totals.Values[0]) != 1 {
		return reporting.AggregateResult{}, errors.New("reporting: database returned an invalid total count")
	}
	total, ok := totals.Values[0][0].(int64)
	if !ok {
		return reporting.AggregateResult{}, errors.New("reporting: database returned an invalid total count")
	}
	return reporting.AggregateResult{Rows: rows, Total: total}, nil
}

func (p *Provider) records(ctx context.Context, query statement) ([]database.Record, []string, error) {
	rows, err := p.pool.Query(ctx, query.sql, query.args...)
	if err != nil {
		return nil, nil, err
	}
	columns := make([]string, len(rows.Fields))
	for index, field := range rows.Fields {
		columns[index] = field.Name
	}
	records := make([]database.Record, 0, len(rows.Values))
	for _, values := range rows.Values {
		record := make(database.Record, len(columns))
		for i, column := range columns {
			value := values[i]
			if integer, ok := value.(int64); ok && rows.Fields[i].DataTypeID == pgtype.Int8OID {
				// Match node-postgres and preserve precision in JavaScript consumers.
				record[column] = strconv.FormatInt(integer, 10)
				continue
			}
			if valuer, ok := value.(driver.Valuer); ok {
				record[column], err = valuer.Value()
				if err != nil {
					return nil, nil, err
				}
				continue
			}
			record[column] = value
		}
		records = append(records, record)
	}
	return records, columns, nil
}

func (p *Provider) TimeSeries(ctx context.Context, query reporting.TimeSeriesQuery) (reporting.TimeSeriesResult, error) {
	result, _, err := p.timeSeries(ctx, query)
	return result, err
}

func (p *Provider) timeSeries(ctx context.Context, query reporting.TimeSeriesQuery) (reporting.TimeSeriesResult, []string, error) {
	statement, err := p.timeSeriesSQL(query)
	if err != nil {
		return reporting.TimeSeriesResult{}, nil, err
	}
	rows, columns, err := p.records(ctx, statement)
	if err != nil {
		return reporting.TimeSeriesResult{}, nil, err
	}
	if len(rows) > reportRowCeiling {
		return reporting.TimeSeriesResult{}, nil, errors.New("reporting: time series exceeds the 100000-row limit")
	}
	points := make([]reporting.TimeSeriesPoint, 0, len(rows))
	for _, row := range rows {
		date, err := asTime(row["date"])
		if err != nil {
			return reporting.TimeSeriesResult{}, nil, err
		}
		point := reporting.TimeSeriesPoint{Date: date.UTC().Format(dateLayout), Values: make(map[string]float64, len(row)-1)}
		for _, column := range columns[1:] {
			if row[column] == nil {
				point.Values[column] = 0
				continue
			}
			number, err := strconv.ParseFloat(fmt.Sprint(row[column]), 64)
			if err != nil || math.IsNaN(number) || math.IsInf(number, 0) {
				return reporting.TimeSeriesResult{}, nil, errors.New("reporting: time series measure must produce a finite number")
			}
			point.Values[column] = number
		}
		points = append(points, point)
	}
	return reporting.TimeSeriesResult{Points: points, Interval: query.Interval}, columns, nil
}

func asTime(value any) (time.Time, error) {
	switch item := value.(type) {
	case time.Time:
		return item, nil
	case string:
		for _, layout := range []string{time.RFC3339Nano, "2006-01-02 15:04:05", "2006-01-02"} {
			if parsed, err := time.Parse(layout, item); err == nil {
				return parsed, nil
			}
		}
	}
	return time.Time{}, errors.New("reporting: database returned an invalid timestamp")
}

func (p *Provider) Export(ctx context.Context, query reporting.Query, format reporting.ExportFormat) ([]byte, error) {
	if !validFormat(format) {
		return nil, errors.New("reporting: unsupported export format")
	}
	rows, columns, err := p.exportRows(ctx, query)
	if err != nil {
		return nil, err
	}
	switch format {
	case reporting.CSV:
		return sheetfmt.CSV(rows, columns, ',')
	case reporting.XLSX:
		return sheetfmt.Excel(rows, columns, "Report"), nil
	default:
		return json.MarshalIndent(rows, "", "  ")
	}
}

func validFormat(format reporting.ExportFormat) bool {
	return format == reporting.CSV || format == reporting.XLSX || format == reporting.JSON
}

func (p *Provider) exportRows(ctx context.Context, query reporting.Query) ([]database.Record, []string, error) {
	switch query := normalizeQuery(query).(type) {
	case reporting.AggregateQuery:
		data, _, err := p.aggregateSQL(query)
		if err != nil {
			return nil, nil, err
		}
		return p.records(ctx, data)
	case reporting.TimeSeriesQuery:
		data, columns, err := p.timeSeries(ctx, query)
		if err != nil {
			return nil, nil, err
		}
		rows := make([]database.Record, 0, len(data.Points))
		for _, point := range data.Points {
			row := make(database.Record, len(point.Values)+1)
			row["date"] = point.Date
			for column, value := range point.Values {
				row[column] = value
			}
			rows = append(rows, row)
		}
		return rows, columns, nil
	default:
		return nil, nil, errors.New("reporting: query is required")
	}
}

func normalizeQuery(query reporting.Query) reporting.Query {
	switch value := query.(type) {
	case *reporting.AggregateQuery:
		if value != nil {
			return *value
		}
		return nil
	case *reporting.TimeSeriesQuery:
		if value != nil {
			return *value
		}
		return nil
	default:
		return query
	}
}
