package csv

import (
	"context"
	"errors"
	"reflect"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/importexport"
	"github.com/molecule-dev/molecule/go/internal/sheetfmt"
)

var operators = map[importexport.Operator]database.Operator{
	importexport.Equal: database.Equal, importexport.NotEqual: database.NotEqual, importexport.Greater: database.Greater,
	importexport.AtLeast: database.AtLeast, importexport.Less: database.Less, importexport.AtMost: database.AtMost,
	importexport.In: database.In, importexport.NotIn: database.NotIn, importexport.Like: database.Like,
}

func conditions(query importexport.ExportQuery) ([]database.Condition, error) {
	where := make([]database.Condition, 0, len(query.Filters))
	for _, filter := range query.Filters {
		if filter.Operator == importexport.Between {
			rangeValues := reflect.ValueOf(filter.Value)
			if !rangeValues.IsValid() || rangeValues.Kind() != reflect.Slice && rangeValues.Kind() != reflect.Array || rangeValues.Len() != 2 {
				return nil, errors.New("import/export: between requires two bounds")
			}
			where = append(where, database.Condition{Field: filter.Field, Operator: database.AtLeast, Value: rangeValues.Index(0).Interface()},
				database.Condition{Field: filter.Field, Operator: database.AtMost, Value: rangeValues.Index(1).Interface()})
			continue
		}
		op, ok := operators[filter.Operator]
		if !ok {
			return nil, errors.New("import/export: unknown export filter operator")
		}
		where = append(where, database.Condition{Field: filter.Field, Operator: op, Value: filter.Value})
	}
	return where, nil
}

func (p *Provider) ExportJSON(ctx context.Context, table string, query importexport.ExportQuery) ([]database.Record, error) {
	where, err := conditions(query)
	if err != nil {
		return nil, err
	}
	limit := p.config.MaxExportRows
	if query.Limit != nil {
		if *query.Limit < 0 {
			return nil, errors.New("import/export: export limit must be nonnegative")
		}
		limit = min(limit, *query.Limit)
	}
	order := make([]database.Order, 0, len(query.OrderBy))
	for _, value := range query.OrderBy {
		if value.Direction != "asc" && value.Direction != "desc" {
			return nil, errors.New("import/export: unknown export sort direction")
		}
		order = append(order, database.Order{Field: value.Field, Descending: value.Direction == "desc"})
	}
	return p.config.Store.FindMany(ctx, table, database.FindOptions{Where: where, Order: order, Select: query.Columns, Limit: &limit})
}

func (p *Provider) ExportCSV(ctx context.Context, table string, query importexport.ExportQuery) ([]byte, error) {
	rows, err := p.ExportJSON(ctx, table, query)
	if err != nil {
		return nil, err
	}
	return sheetfmt.CSV(rows, query.Columns, p.config.Delimiter)
}

func (p *Provider) ExportExcel(ctx context.Context, table string, query importexport.ExportQuery) ([]byte, error) {
	rows, err := p.ExportJSON(ctx, table, query)
	if err != nil {
		return nil, err
	}
	return sheetfmt.Excel(rows, query.Columns, "Sheet1"), nil
}
