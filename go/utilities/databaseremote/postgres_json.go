package databaseremote

import (
	"encoding/json"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
)

// The published pg driver decodes these arrays and leaves unregistered types
// as PostgreSQL text. Big integers and other text elements retain their bytes.
var postgresArrayElements = map[uint32]func(*pgtype.Map, string) any{
	pgtype.CIDRArrayOID:        postgresTextElement,
	pgtype.BPCharArrayOID:      postgresTextElement,
	pgtype.VarcharArrayOID:     postgresTextElement,
	pgtype.TextArrayOID:        postgresTextElement,
	pgtype.Int8ArrayOID:        postgresTextElement,
	pgtype.MacaddrArrayOID:     postgresTextElement,
	pgtype.InetArrayOID:        postgresTextElement,
	pgtype.NumrangeArrayOID:    postgresTextElement,
	pgtype.UUIDArrayOID:        postgresTextElement,
	pgtype.TimeArrayOID:        postgresTextElement,
	pgtype.TimetzArrayOID:      postgresTextElement,
	791:                        postgresTextElement, // money[]
	1008:                       postgresTextElement, // regproc[]
	pgtype.BoolArrayOID:        func(_ *pgtype.Map, value string) any { return value == "t" },
	pgtype.Int2ArrayOID:        postgresIntElement,
	pgtype.Int4ArrayOID:        postgresIntElement,
	pgtype.OIDArrayOID:         postgresIntElement,
	pgtype.Float4ArrayOID:      postgresFloatElement,
	pgtype.Float8ArrayOID:      postgresFloatElement,
	pgtype.NumericArrayOID:     postgresFloatElement,
	pgtype.JSONArrayOID:        postgresJSONElement,
	pgtype.JSONBArrayOID:       postgresJSONElement,
	pgtype.ByteaArrayOID:       postgresTypedElement(pgtype.ByteaOID),
	pgtype.DateArrayOID:        postgresTypedElement(pgtype.DateOID),
	pgtype.TimestampArrayOID:   postgresTypedElement(pgtype.TimestampOID),
	pgtype.TimestamptzArrayOID: postgresTypedElement(pgtype.TimestamptzOID),
	pgtype.PointArrayOID:       postgresTypedElement(pgtype.PointOID),
	pgtype.IntervalArrayOID:    postgresTypedElement(pgtype.IntervalOID),
}

func postgresJSON(decoder *pgtype.Map, dataType, raw string) (any, bool) {
	oid, err := strconv.ParseUint(dataType, 10, 32)
	if err != nil {
		return nil, false
	}
	typeID := uint32(oid)
	switch typeID {
	case pgtype.PointOID, pgtype.CircleOID, pgtype.IntervalOID:
		return postgresTypedJSON(decoder, typeID, raw), true
	}
	convert, ok := postgresArrayElements[typeID]
	if !ok {
		return nil, false
	}
	var array pgtype.Array[pgtype.Text]
	if err := decoder.Scan(pgtype.TextArrayOID, pgtype.TextFormatCode, []byte(raw), &array); err != nil || len(array.Dims) > 6 {
		return nil, false
	}
	if len(array.Dims) == 0 {
		return []any{}, true
	}
	var index int
	return arrayJSONDimension(array.Dims, array.Elements, &index, func(value string) any { return convert(decoder, value) }), true
}

func arrayJSONDimension(dims []pgtype.ArrayDimension, values []pgtype.Text, index *int, convert func(string) any) []any {
	items := make([]any, int(dims[0].Length))
	for i := range items {
		if len(dims) > 1 {
			items[i] = arrayJSONDimension(dims[1:], values, index, convert)
			continue
		}
		value := values[*index]
		*index = *index + 1
		if value.Valid {
			items[i] = convert(value.String)
		}
	}
	return items
}

func postgresTextElement(_ *pgtype.Map, value string) any { return value }

func postgresIntElement(_ *pgtype.Map, value string) any {
	number, err := strconv.ParseInt(value, 10, 64)
	if err != nil {
		return nil
	}
	return number
}

func postgresFloatElement(_ *pgtype.Map, value string) any {
	number, _ := strconv.ParseFloat(value, 64)
	return resultValue(PostgreSQL, "", number)
}

func postgresJSONElement(_ *pgtype.Map, value string) any {
	if !json.Valid([]byte(value)) {
		return nil
	}
	return json.RawMessage(value)
}

func postgresTypedElement(oid uint32) func(*pgtype.Map, string) any {
	return func(decoder *pgtype.Map, value string) any {
		return postgresTypedJSON(decoder, oid, value)
	}
}

func postgresTypedJSON(decoder *pgtype.Map, oid uint32, value string) any {
	dataType, found := decoder.TypeForOID(oid)
	if !found {
		return value
	}
	decoded, err := dataType.Codec.DecodeValue(decoder, oid, pgtype.TextFormatCode, []byte(value))
	if err != nil {
		return nil
	}
	switch decoded := decoded.(type) {
	case pgtype.InfinityModifier:
		return nil
	case pgtype.Point:
		return map[string]any{"x": resultValue(PostgreSQL, "", decoded.P.X), "y": resultValue(PostgreSQL, "", decoded.P.Y)}
	case pgtype.Circle:
		return map[string]any{"x": resultValue(PostgreSQL, "", decoded.P.X), "y": resultValue(PostgreSQL, "", decoded.P.Y), "radius": resultValue(PostgreSQL, "", decoded.R)}
	case pgtype.Interval:
		return postgresIntervalJSON(decoded)
	default:
		return resultValue(PostgreSQL, "", decoded)
	}
}

func postgresIntervalJSON(interval pgtype.Interval) map[string]any {
	const microsPerSecond = int64(time.Second / time.Microsecond)
	seconds := interval.Microseconds / microsPerSecond
	result := make(map[string]any)
	for _, part := range []struct {
		name  string
		value int64
	}{
		{"years", int64(interval.Months / 12)}, {"months", int64(interval.Months % 12)},
		{"days", int64(interval.Days)}, {"hours", seconds / 3600},
		{"minutes", seconds / 60 % 60}, {"seconds", seconds % 60},
	} {
		if part.value != 0 {
			result[part.name] = part.value
		}
	}
	if micros := interval.Microseconds % microsPerSecond; micros != 0 {
		result["milliseconds"] = float64(micros) / 1000
	}
	return result
}
