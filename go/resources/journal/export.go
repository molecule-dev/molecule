package journal

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const maxExportEntries = 10_000
const maxExportContent = 12 << 20

type ExportRecord struct {
	ID        string   `json:"id"`
	Date      string   `json:"date"`
	Title     string   `json:"title"`
	Mood      Mood     `json:"mood"`
	Tags      []string `json:"tags"`
	WordCount int      `json:"word_count"`
	Body      string   `json:"body"`
}

type Download struct {
	ContentType string
	Name        string
	Body        []byte
}

func (s *Service) Export(ctx context.Context, user, format string) (Download, error) {
	if !uuid.Valid(user) {
		return Download{}, ErrNotFound
	}
	format = strings.ToLower(format)
	if !validFormat(format) {
		return Download{}, ErrFormat
	}
	now := s.clock().UTC()
	records, err := s.ExportEntries(ctx, user, 0)
	if err != nil {
		return Download{}, err
	}
	return FormatExport(records, format, now)
}

// ExportEntries reads a consistent owner-scoped snapshot. A zero limit uses
// the default of 10,000 entries, which is also the maximum.
func (s *Service) ExportEntries(ctx context.Context, user string, limit int) ([]ExportRecord, error) {
	if !uuid.Valid(user) {
		return nil, ErrNotFound
	}
	if limit == 0 {
		limit = maxExportEntries
	}
	limit = min(maxExportEntries, max(1, limit))
	records := make([]ExportRecord, 0)
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if err := lockOwner(ctx, tx, user); err != nil {
			return err
		}
		const pageSize = 100
		var budget int
		for offset := 0; offset < limit; offset += pageSize {
			size := min(pageSize, limit-offset)
			entries, err := s.page(ctx, tx, user, size, offset)
			if err != nil {
				return err
			}
			for _, entry := range entries {
				budget += len(entry.Body) + len(entry.Title) + len(strings.Join(entry.Tags, ""))
				if budget > maxExportContent {
					return ErrExportSize
				}
				records = append(records, ExportRecord{entry.ID, entry.Date, entry.Title, entry.Mood, entry.Tags, entry.WordCount, entry.Body})
			}
			if len(entries) < size {
				break
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return records, nil
}

func validFormat(format string) bool { return format == "json" || format == "csv" || format == "txt" }

// FormatExport encodes journal records as JSON, CSV or plain text.
func FormatExport(records []ExportRecord, format string, now time.Time) (Download, error) {
	format = strings.ToLower(format)
	now = now.UTC()
	out := Download{Name: "journal-" + now.Format(time.DateOnly) + "." + format}
	stamp := resourcewire.Time(now)
	switch format {
	case "json":
		if records == nil {
			records = []ExportRecord{}
		}
		out.ContentType = "application/json; charset=utf-8"
		value := struct {
			ExportedAt string         `json:"exported_at"`
			Records    []ExportRecord `json:"records"`
		}{ExportedAt: stamp, Records: records}
		var encoded bytes.Buffer
		encoder := json.NewEncoder(&encoded)
		encoder.SetEscapeHTML(false)
		encoder.SetIndent("", "  ")
		if err := encoder.Encode(value); err != nil {
			return Download{}, err
		}
		out.Body = bytes.TrimSuffix(encoded.Bytes(), []byte{'\n'})
	case "csv":
		out.ContentType = "text/csv; charset=utf-8"
		var text strings.Builder
		text.WriteString("id,date,title,mood,tags,word_count,body")
		for _, row := range records {
			text.WriteByte('\n')
			values := []string{row.ID, row.Date, row.Title, string(row.Mood), strings.Join(row.Tags, "|"), strconv.Itoa(row.WordCount), row.Body}
			for index, value := range values {
				if index != 0 {
					text.WriteByte(',')
				}
				if strings.ContainsAny(value, "\",\n\r") {
					text.WriteString("\"" + strings.ReplaceAll(value, "\"", "\"\"") + "\"")
				} else {
					text.WriteString(value)
				}
			}
		}
		out.Body = []byte(text.String())
	case "txt":
		out.ContentType = "text/plain; charset=utf-8"
		var text strings.Builder
		fmt.Fprintf(&text, "Journal export — %s\n", stamp)
		for _, row := range records {
			fmt.Fprintf(&text, "\n# %s  •  %s\n", row.Date, strings.ToUpper(string(row.Mood)))
			if row.Title != "" {
				fmt.Fprintf(&text, "## %s\n", row.Title)
			}
			fmt.Fprintf(&text, "\n%s\n", row.Body)
			if len(row.Tags) != 0 {
				fmt.Fprintf(&text, "Tags: %s\n", strings.Join(row.Tags, ", "))
			}
			text.WriteString("\n-----\n")
		}
		out.Body = []byte(text.String())
	default:
		return Download{}, ErrFormat
	}
	return out, nil
}
