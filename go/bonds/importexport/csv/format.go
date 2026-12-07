package csv

import (
	"bytes"
	"context"
	standardcsv "encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/utilities/feed"
)

var (
	ErrByteLimit = errors.New("import/export: CSV exceeds the configured byte limit")
	ErrRowLimit  = errors.New("import/export: input exceeds the configured row limit")
	numericText  = regexp.MustCompile(`^-?[0-9]+(?:\.[0-9]+)?$`)
)

type contextReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r contextReader) Read(output []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(output)
}

func parse(ctx context.Context, source io.Reader, config Config) ([]database.Record, error) {
	if source == nil {
		return nil, errors.New("import/export: CSV reader required")
	}
	data, err := io.ReadAll(io.LimitReader(contextReader{ctx, source}, config.MaxImportBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > config.MaxImportBytes {
		return nil, ErrByteLimit
	}
	data = bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})
	reader := standardcsv.NewReader(bytes.NewReader(data))
	reader.Comma, reader.FieldsPerRecord = config.Delimiter, -1
	var header []string
	result := []database.Record{}
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		values, err := reader.Read()
		if errors.Is(err, io.EOF) {
			return result, nil
		}
		if err != nil {
			return nil, err
		}
		if !slices.ContainsFunc(values, func(value string) bool { return value != "" }) {
			continue
		}
		if header == nil {
			seen := make(map[string]bool, len(values))
			for _, column := range values {
				if column == "" || seen[column] {
					return nil, errors.New("import/export: headers must be unique and nonempty")
				}
				seen[column] = true
			}
			header = values
			continue
		}
		if len(result) == config.MaxImportRows {
			return nil, ErrRowLimit
		}
		row := make(database.Record, len(header))
		for i, column := range header {
			value := ""
			if i < len(values) {
				value = values[i]
			}
			row[column] = value
		}
		result = append(result, row)
	}
}

func text(value any) string {
	switch item := value.(type) {
	case nil:
		return ""
	case string:
		return item
	case []byte:
		return string(item)
	case time.Time:
		return item.UTC().Format(time.RFC3339Nano)
	case []string:
		return strings.Join(item, ",")
	case []any:
		items := make([]string, len(item))
		for i, value := range item {
			items[i] = text(value)
		}
		return strings.Join(items, ",")
	case database.Record, map[string]any:
		return "[object Object]"
	default:
		return fmt.Sprint(item)
	}
}

func number(value any) bool {
	switch value.(type) {
	case int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, float32, float64, json.Number:
		return true
	default:
		return false
	}
}

func spreadsheetText(value any) string {
	raw := text(value)
	trimmed := strings.TrimLeftFunc(raw, unicode.IsSpace)
	if !number(value) && !numericText.MatchString(raw) &&
		(len(raw) > 0 && (raw[0] == '\t' || raw[0] == '\r') || len(trimmed) > 0 && strings.ContainsRune("=+-@", rune(trimmed[0]))) {
		return "'" + raw
	}
	return raw
}

func headers(rows []database.Record, columns []string) []string {
	if len(columns) == 0 && len(rows) != 0 {
		return slices.Sorted(maps.Keys(rows[0]))
	}
	return columns
}

func formatCSV(rows []database.Record, columns []string, delimiter rune) ([]byte, error) {
	if len(rows) == 0 {
		return []byte{}, nil
	}
	columns = headers(rows, columns)
	var output bytes.Buffer
	writer := standardcsv.NewWriter(&output)
	writer.Comma = delimiter
	fields := make([]string, len(columns))
	for i, column := range columns {
		fields[i] = spreadsheetText(column)
	}
	if err := writer.Write(fields); err != nil {
		return nil, err
	}
	for _, row := range rows {
		for i, column := range columns {
			fields[i] = spreadsheetText(row[column])
		}
		if err := writer.Write(fields); err != nil {
			return nil, err
		}
	}
	writer.Flush()
	return bytes.TrimSuffix(output.Bytes(), []byte{'\n'}), writer.Error()
}

const workbookStart = `<?xml version="1.0"?>` + "\n" + `<?mso-application progid="Excel.Sheet"?>` + "\n" + `<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">`

func formatExcel(rows []database.Record, columns []string) []byte {
	if len(rows) == 0 {
		return []byte(workbookStart + `<Worksheet ss:Name="Sheet1"><Table></Table></Worksheet></Workbook>`)
	}
	columns = headers(rows, columns)
	var output strings.Builder
	output.WriteString(workbookStart + "\n" + `<Worksheet ss:Name="Sheet1">` + "\n<Table>\n")
	rowXML := func(value func(string) any) {
		output.WriteString("<Row>")
		for _, column := range columns {
			item := value(column)
			typeName := "String"
			if number(item) {
				typeName = "Number"
			}
			output.WriteString(`<Cell><Data ss:Type="` + typeName + `">` + feed.EscapeXML(text(item)) + `</Data></Cell>`)
		}
		output.WriteString("</Row>\n")
	}
	rowXML(func(column string) any { return column })
	for _, row := range rows {
		rowXML(func(column string) any { return row[column] })
	}
	output.WriteString("</Table>\n</Worksheet>\n</Workbook>")
	return []byte(output.String())
}
