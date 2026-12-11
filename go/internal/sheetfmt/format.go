// Package sheetfmt formats tabular records for spreadsheet readers.
package sheetfmt

import (
	"bytes"
	standardcsv "encoding/csv"
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/xmlwire"
)

var numericText = regexp.MustCompile(`^-?[0-9]+(?:\.[0-9]+)?$`)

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

func CSV(rows []database.Record, columns []string, delimiter rune) ([]byte, error) {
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

func Excel(rows []database.Record, columns []string, sheet string) []byte {
	worksheet := `<Worksheet ss:Name="` + xmlwire.Escape(sheet) + `">`
	if len(rows) == 0 {
		return []byte(workbookStart + worksheet + `<Table></Table></Worksheet></Workbook>`)
	}
	columns = headers(rows, columns)
	var output strings.Builder
	output.WriteString(workbookStart + "\n" + worksheet + "\n<Table>\n")
	rowXML := func(value func(string) any) {
		output.WriteString("<Row>")
		for _, column := range columns {
			item := value(column)
			typeName := "String"
			if number(item) {
				typeName = "Number"
			}
			output.WriteString(`<Cell><Data ss:Type="` + typeName + `">` + xmlwire.Escape(text(item)) + `</Data></Cell>`)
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
