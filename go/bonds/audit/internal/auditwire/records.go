package auditwire

import (
	"bytes"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/audit"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const ISO = "2006-01-02T15:04:05.000Z"

var ErrInput = errors.New("audit: invalid entry")

func NewRecord(entry audit.Entry, now time.Time) (audit.Record, error) {
	for _, value := range []string{entry.Actor, entry.Action, entry.Resource} {
		if strings.TrimSpace(value) == "" || strings.ContainsRune(value, 0) {
			return audit.Record{}, ErrInput
		}
	}
	for _, value := range []*string{entry.ResourceID, entry.IP, entry.UserAgent} {
		if value != nil && strings.ContainsRune(*value, 0) {
			return audit.Record{}, ErrInput
		}
	}
	return audit.Record{ID: uuid.New(), Entry: entry, Timestamp: now.UTC().Truncate(time.Millisecond)}, nil
}

func Normalize(query audit.Query) audit.Query {
	query.Page = max(1, query.Page)
	if query.PerPage == 0 {
		query.PerPage = 20
	}
	query.PerPage = max(1, query.PerPage)
	return query
}

func Page(query audit.Query, total int64) (audit.Page, bool) {
	result := audit.Page{Data: []audit.Record{}, Total: total, Page: query.Page, PerPage: query.PerPage}
	if total > 0 {
		result.TotalPages = (total-1)/int64(query.PerPage) + 1
	}
	return result, int64(query.Page) <= result.TotalPages
}

func Optional(text *string) string {
	if text == nil {
		return ""
	}
	return *text
}

func MarshalRecord(record audit.Record) struct {
	ID string `json:"id"`
	audit.Entry
	Timestamp string `json:"timestamp"`
} {
	return struct {
		ID string `json:"id"`
		audit.Entry
		Timestamp string `json:"timestamp"`
	}{record.ID, record.Entry, record.Timestamp.UTC().Format(ISO)}
}

func Export(records []audit.Record, format audit.Format) ([]byte, error) {
	switch format {
	case audit.JSON:
		values := make([]any, 0, len(records))
		for _, record := range records {
			values = append(values, MarshalRecord(record))
		}
		buffer := new(bytes.Buffer)
		encoder := json.NewEncoder(buffer)
		encoder.SetEscapeHTML(false)
		encoder.SetIndent("", "  ")
		if err := encoder.Encode(values); err != nil {
			return nil, err
		}
		return bytes.TrimSuffix(buffer.Bytes(), []byte{'\n'}), nil
	case audit.CSV:
		return encodeCSV(records)
	default:
		return nil, fmt.Errorf("audit: unknown export format %q", format)
	}
}

func encodeCSV(records []audit.Record) ([]byte, error) {
	var buffer bytes.Buffer
	writer := csv.NewWriter(&buffer)
	if err := writer.Write([]string{"id", "actor", "action", "resource", "resourceId", "details", "ip", "userAgent", "timestamp"}); err != nil {
		return nil, err
	}
	for _, record := range records {
		var details string
		if record.Details != nil {
			body, err := json.Marshal(record.Details)
			if err != nil {
				return nil, err
			}
			details = string(body)
		}
		if err := writer.Write([]string{record.ID, record.Actor, record.Action, record.Resource,
			Optional(record.ResourceID), details, Optional(record.IP), Optional(record.UserAgent), record.Timestamp.UTC().Format(ISO)}); err != nil {
			return nil, err
		}
	}
	writer.Flush()
	return bytes.TrimSuffix(buffer.Bytes(), []byte{'\n'}), writer.Error()
}
