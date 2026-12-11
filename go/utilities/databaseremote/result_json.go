package databaseremote

import (
	"encoding/json"
	"math"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
)

// MarshalJSON uses the published drivers' wire shapes while retaining native
// database values for Go callers reading Rows directly.
func (r QueryResult) MarshalJSON() ([]byte, error) {
	type wireResult QueryResult
	result := wireResult(r)
	if len(r.Rows) == 0 || r.engine != PostgreSQL && r.engine != MySQL && r.engine != SQLite {
		return json.Marshal(result)
	}
	types := make(map[string]string, len(r.Columns))
	for _, column := range r.Columns {
		types[column.Name] = column.DataType
	}
	var postgres *pgtype.Map
	if r.engine == PostgreSQL {
		postgres = pgtype.NewMap()
	}
	result.Rows = make([]map[string]any, len(r.Rows))
	for i, row := range r.Rows {
		encoded := make(map[string]any, len(row))
		for name, value := range row {
			dataType := types[name]
			if text, ok := value.(string); ok && postgres != nil {
				if normalized, decoded := postgresJSON(postgres, dataType, text); decoded {
					encoded[name] = normalized
					continue
				}
			}
			encoded[name] = resultValue(r.engine, dataType, value)
		}
		result.Rows[i] = encoded
	}
	return json.Marshal(result)
}

func resultValue(engine Engine, dataType string, value any) any {
	switch value := value.(type) {
	case time.Time:
		return value.UTC().Format("2006-01-02T15:04:05.000Z")
	case []byte:
		return wireBuffer(value)
	case bool:
		if engine == SQLite {
			if value {
				return 1
			}
			return 0
		}
	case float64:
		if math.IsInf(value, 0) || math.IsNaN(value) {
			return nil
		}
	case int64:
		if engine == PostgreSQL && dataType == "20" {
			return strconv.FormatInt(value, 10)
		}
	case string:
		isJSON := engine == PostgreSQL && (dataType == "114" || dataType == "3802") || engine == MySQL && dataType == "245"
		if isJSON && json.Valid([]byte(value)) {
			return json.RawMessage(value)
		}
	}
	return value
}

type wireBuffer []byte

func (b wireBuffer) MarshalJSON() ([]byte, error) {
	contents := make([]int, len(b))
	for index, value := range b {
		contents[index] = int(value)
	}
	return json.Marshal(struct {
		Type string `json:"type"`
		Data []int  `json:"data"`
	}{"Buffer", contents})
}
