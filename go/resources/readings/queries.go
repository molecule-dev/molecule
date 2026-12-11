package readings

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func filters(owner string, query Query) ([]database.Condition, error) {
	if !uuid.Valid(owner) {
		return nil, ErrOwner
	}
	if query.Limit < 0 || query.Limit > MaxBulk {
		return nil, &InputError{Field: "limit"}
	}
	where := []database.Condition{{Field: "owner_id", Operator: database.Equal, Value: owner}}
	if query.SensorID != "" {
		if !validText(query.SensorID, 120) {
			return nil, &InputError{Field: "sensor_id"}
		}
		where = append(where, database.Condition{Field: "sensor_id", Operator: database.Equal, Value: query.SensorID})
	}
	if query.Metric != "" {
		if !validText(query.Metric, 80) {
			return nil, &InputError{Field: "metric"}
		}
		where = append(where, database.Condition{Field: "metric", Operator: database.Equal, Value: query.Metric})
	}
	for _, filter := range []struct {
		value, key string
		operator   database.Operator
	}{{query.From, "from", database.AtLeast}, {query.To, "to", database.AtMost}} {
		if filter.value != "" {
			point, err := timestamp(filter.value, filter.key)
			if err != nil {
				return nil, err
			}
			where = append(where, database.Condition{Field: "recorded_at", Operator: filter.operator, Value: point, Chronological: true})
		}
	}
	return where, nil
}

func (s *Service) ListRaw(ctx context.Context, owner string, query Query) ([]Point, error) {
	where, err := filters(owner, query)
	if err != nil {
		return nil, err
	}
	if query.Limit == 0 {
		query.Limit = 1000
	}
	rows, err := s.store.FindMany(ctx, table, database.FindOptions{Where: where, Limit: &query.Limit,
		Select: []string{"recorded_at", "sensor_id", "metric", "value", "unit"},
		Order:  []database.Order{{Field: "recorded_at", Chronological: true}, {Field: "sensor_id"}, {Field: "metric"}, {Field: "id"}}})
	if err != nil {
		return nil, err
	}
	result := make([]Point, 0, len(rows))
	for _, row := range rows {
		result = append(result, pointFromRow(row))
	}
	return result, nil
}

func (s *Service) ListAggregated(ctx context.Context, owner string, query Query) ([]Aggregate, error) {
	width := query.Granularity.seconds()
	if width == 0 {
		return nil, &InputError{Field: "granularity"}
	}
	conditions, err := filters(owner, query)
	if err != nil {
		return nil, err
	}
	if query.Limit == 0 {
		query.Limit = 5000
	}
	args := make([]any, 0, len(conditions)+1)
	predicates := make([]string, 0, len(conditions))
	for _, filter := range conditions {
		column, placeholder := `"`+filter.Field+`"`, "$"+strconv.Itoa(len(args)+1)
		if filter.Chronological {
			column = database.TimestampExpression(s.pool, column)
			placeholder = database.TimestampExpression(s.pool, placeholder)
		}
		predicates = append(predicates, column+" "+string(filter.Operator)+" "+placeholder)
		args = append(args, filter.Value)
	}
	args = append(args, query.Limit)
	bucket := s.buckets.TimeBucketExpression(`"recorded_at"`, width)
	statement := fmt.Sprintf(`SELECT %s AS bucket_at, "metric", "sensor_id", MIN("value"), MAX("value"),
		AVG("value"), SUM("value"), COUNT(*) FROM "readings"
		WHERE %s GROUP BY bucket_at, "metric", "sensor_id" ORDER BY bucket_at, "metric", "sensor_id" LIMIT $%d`,
		bucket, strings.Join(predicates, " AND "), len(args))
	rows, err := s.pool.Query(ctx, statement, args...)
	if err != nil {
		return nil, err
	}
	result := make([]Aggregate, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 8 {
			return nil, errors.New("readings: database returned an invalid aggregate")
		}
		metric, metricOK := row[1].(string)
		sensor, sensorOK := row[2].(string)
		count, countOK := row[7].(int64)
		value := Aggregate{BucketAt: resourcewire.Time(row[0]), Metric: metric, SensorID: sensor,
			Min: number(row[3]), Max: number(row[4]), Average: number(row[5]), Sum: number(row[6]), Count: count}
		if !metricOK || !sensorOK || !countOK || value.BucketAt == "" || math.IsNaN(value.Sum) || math.IsInf(value.Sum, 0) ||
			math.IsNaN(value.Average) || math.IsInf(value.Average, 0) {
			return nil, errors.New("readings: database returned an invalid aggregate")
		}
		result = append(result, value)
	}
	return result, nil
}
