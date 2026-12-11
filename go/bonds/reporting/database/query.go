package reportdb

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"regexp"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/reporting"
)

var identifierPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,62}$`)

const maxParameters = 10_000

var functions = map[reporting.AggregateFunction]string{
	reporting.Count: "COUNT", reporting.Sum: "SUM", reporting.Average: "AVG", reporting.Minimum: "MIN", reporting.Maximum: "MAX",
	// CountDistinct uses a DISTINCT argument to COUNT.
	reporting.CountDistinct: "COUNT",
}

var comparisons = map[reporting.FilterOperator]string{
	reporting.Equal: "=", reporting.NotEqual: "!=", reporting.Greater: ">", reporting.AtLeast: ">=",
	reporting.Less: "<", reporting.AtMost: "<=", reporting.Like: "LIKE",
}

type statement struct {
	sql  string
	args []any
}

func (s *statement) bind(value any) string {
	if number, ok := value.(json.Number); ok {
		if integer, err := number.Int64(); err == nil {
			value = integer
		} else if decimal, err := number.Float64(); err == nil {
			value = decimal
		}
	}
	s.args = append(s.args, value)
	return "$" + strconv.Itoa(len(s.args))
}

func identifier(name string) (string, error) {
	if !identifierPattern.MatchString(name) {
		return "", errors.New("reporting: invalid SQL identifier")
	}
	return `"` + name + `"`, nil
}

func selection(groups []string, measures []reporting.Measure) ([]string, map[string]string, error) {
	if len(groups)+len(measures) == 0 || len(groups)+len(measures) > 100 {
		return nil, nil, errors.New("reporting: supply between 1 and 100 result columns")
	}
	columns := make([]string, 0, len(groups)+len(measures))
	aliases := make(map[string]string, cap(columns))
	for _, name := range groups {
		quoted, err := identifier(name)
		if err != nil {
			return nil, nil, err
		}
		if _, seen := aliases[name]; seen {
			return nil, nil, errors.New("reporting: duplicate result column")
		}
		columns = append(columns, quoted)
		aliases[name] = quoted
	}
	for _, measure := range measures {
		function, ok := functions[measure.Function]
		if !ok {
			return nil, nil, errors.New("reporting: unsupported aggregate function")
		}
		field := "*"
		if measure.Field != "*" {
			var err error
			field, err = identifier(measure.Field)
			if err != nil {
				return nil, nil, err
			}
		} else if measure.Function != reporting.Count {
			return nil, nil, errors.New("reporting: only count accepts the wildcard field")
		}
		if measure.Function == reporting.CountDistinct {
			field = "DISTINCT " + field
		}
		name := measure.Alias
		if name == "" {
			name = strings.TrimPrefix(measure.Field, "*") + "_" + string(measure.Function)
			if measure.Field == "*" {
				name = "_" + name
			}
		}
		alias, err := identifier(name)
		if err != nil {
			return nil, nil, err
		}
		if _, seen := aliases[name]; seen {
			return nil, nil, errors.New("reporting: duplicate result column")
		}
		expression := function + "(" + field + ")"
		columns = append(columns, expression+" AS "+alias)
		aliases[name] = expression
	}
	return columns, aliases, nil
}

func (s *statement) filters(filters []reporting.Filter, aliases map[string]string) ([]string, error) {
	if len(filters) > 100 {
		return nil, errors.New("reporting: too many filters")
	}
	predicates := make([]string, 0, len(filters))
	for _, filter := range filters {
		column, ok := aliases[filter.Field]
		if !ok {
			var err error
			column, err = identifier(filter.Field)
			if err != nil {
				return nil, err
			}
		}
		var condition string
		if operator, ok := comparisons[filter.Operator]; ok {
			condition = column + " " + operator + " " + s.bind(filter.Value)
		} else {
			var err error
			condition, err = s.listFilter(column, filter)
			if err != nil {
				return nil, err
			}
		}
		predicates = append(predicates, condition)
	}
	return predicates, nil
}

func (s *statement) listFilter(column string, filter reporting.Filter) (string, error) {
	values := reflect.ValueOf(filter.Value)
	if !values.IsValid() || values.Kind() != reflect.Slice && values.Kind() != reflect.Array {
		return "", errors.New("reporting: expected a value list for the filter")
	}
	if len(s.args)+values.Len() >= maxParameters {
		return "", errors.New("reporting: too many filter parameters")
	}
	switch filter.Operator {
	case reporting.Between:
		if values.Len() != 2 {
			return "", errors.New("reporting: between requires exactly two bounds")
		}
		return column + " BETWEEN " + s.bind(values.Index(0).Interface()) + " AND " + s.bind(values.Index(1).Interface()), nil
	case reporting.In, reporting.NotIn:
		if values.Len() == 0 {
			return "", errors.New("reporting: membership requires at least one value")
		}
		placeholders := make([]string, values.Len())
		for i := range placeholders {
			placeholders[i] = s.bind(values.Index(i).Interface())
		}
		operator := " IN "
		if filter.Operator == reporting.NotIn {
			operator = " NOT IN "
		}
		return column + operator + "(" + strings.Join(placeholders, ", ") + ")", nil
	default:
		return "", errors.New("reporting: unsupported filter operator")
	}
}

func (p *Provider) table(name string) (string, error) {
	if table, ok := p.tables[name]; ok {
		return table, nil
	}
	return "", errors.New("reporting: table is outside the configured report sources")
}

func (p *Provider) aggregateSQL(q reporting.AggregateQuery) (data, count statement, err error) {
	table, err := p.table(q.Table)
	if err != nil {
		return data, count, err
	}
	columns, aliases, err := selection(q.Dimensions, q.Measures)
	if err != nil {
		return data, count, err
	}
	if q.Limit != nil && (*q.Limit < 0 || *q.Limit > reportRowCeiling) {
		return data, count, errors.New("reporting: limit must be between 0 and 100000")
	}
	data.sql = "SELECT " + strings.Join(columns, ", ") + " FROM " + table
	where, err := data.filters(q.Filters, nil)
	if err != nil {
		return data, count, err
	}
	count.sql = "SELECT COUNT(*) FROM " + table
	if len(where) != 0 {
		clause := " WHERE " + strings.Join(where, " AND ")
		data.sql += clause
		count.sql += clause
		count.args = append(count.args, data.args...)
	}
	if len(q.Dimensions) > 0 {
		data.sql += " GROUP BY " + strings.Join(columns[:len(q.Dimensions)], ", ")
	}
	having, err := data.filters(q.Having, aliases)
	if err != nil {
		return data, count, err
	}
	if len(having) > 0 {
		data.sql += " HAVING " + strings.Join(having, " AND ")
	}
	if len(q.Dimensions) > 0 {
		count.sql = "SELECT COUNT(*) FROM (" + data.sql + ") AS report_groups"
		count.args = append(count.args[:0], data.args...)
	}
	order := make([]string, 0, len(q.OrderBy))
	for _, item := range q.OrderBy {
		if _, ok := aliases[item.Field]; !ok {
			return data, count, errors.New("reporting: sort must name a result column")
		}
		if item.Direction != reporting.Ascending && item.Direction != reporting.Descending {
			return data, count, errors.New("reporting: unsupported sort direction")
		}
		order = append(order, `"`+item.Field+`" `+strings.ToUpper(string(item.Direction)))
	}
	if len(order) > 0 {
		data.sql += " ORDER BY " + strings.Join(order, ", ")
	}
	limit := p.maxRows
	if q.Limit != nil {
		limit = *q.Limit
	}
	data.sql += " LIMIT " + data.bind(limit)
	return data, count, nil
}

func (p *Provider) timeSeriesSQL(q reporting.TimeSeriesQuery) (statement, error) {
	var result statement
	table, err := p.table(q.Table)
	if err != nil {
		return result, err
	}
	field, err := identifier(q.DateField)
	if err != nil {
		return result, err
	}
	bucket, err := p.calendar.CalendarBucketExpression(field, string(q.Interval))
	if err != nil {
		return result, err
	}
	columns, _, err := selection([]string{"date"}, q.Measures)
	if err != nil {
		return result, err
	}
	columns[0] = bucket + ` AS "date"`
	predicates, err := result.filters(q.Filters, nil)
	if err != nil {
		return result, err
	}
	if q.StartDate != nil && q.EndDate != nil && q.StartDate.After(*q.EndDate) {
		return result, errors.New("reporting: start date is after end date")
	}
	if q.StartDate != nil {
		start := database.TimestampExpression(p.pool, result.bind(q.StartDate.UTC()))
		predicates = append(predicates, database.TimestampExpression(p.pool, field)+" >= "+start)
	}
	if q.EndDate != nil {
		end := database.TimestampExpression(p.pool, result.bind(q.EndDate.UTC()))
		predicates = append(predicates, database.TimestampExpression(p.pool, field)+" <= "+end)
	}
	predicates = append(predicates, "("+bucket+") IS NOT NULL")
	result.sql = fmt.Sprintf("SELECT %s FROM %s WHERE %s GROUP BY 1 ORDER BY 1 LIMIT %s",
		strings.Join(columns, ", "), table, strings.Join(predicates, " AND "), result.bind(reportRowCeiling+1))
	return result, nil
}
