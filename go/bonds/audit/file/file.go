// Package file stores audit records in append-only, day-rotated NDJSON files.
package file

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/audit/internal/auditwire"
	"github.com/molecule-dev/molecule/go/core/audit"
)

const defaultMaxSize = 10 * 1024 * 1024

var safePrefix = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]*$`)

type Config struct {
	Directory   string
	MaxFileSize int64
	FilePrefix  string
	Clock       func() time.Time
}

type Provider struct {
	config Config
	mu     sync.RWMutex
}

var _ audit.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Directory == "" {
		config.Directory = "./audit-logs"
	}
	if config.FilePrefix == "" {
		config.FilePrefix = "audit"
	}
	if config.MaxFileSize == 0 {
		config.MaxFileSize = defaultMaxSize
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	if !safePrefix.MatchString(config.FilePrefix) || config.MaxFileSize < 1 {
		return nil, errors.New("audit file: invalid rotation configuration")
	}
	return &Provider{config: config}, nil
}

func (p *Provider) Log(ctx context.Context, entry audit.Entry) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	when := p.config.Clock().UTC()
	record, err := auditwire.NewRecord(entry, when)
	if err != nil {
		return err
	}
	line, err := json.Marshal(auditwire.MarshalRecord(record))
	if err != nil {
		return err
	}
	line = append(line, '\n')
	p.mu.Lock()
	defer p.mu.Unlock()
	root, err := os.OpenRoot(p.config.Directory)
	if err != nil {
		return err
	}
	defer root.Close()
	base := p.config.FilePrefix + "-" + when.Format(time.DateOnly)
	name := base + ".ndjson"
	mode := os.O_WRONLY | os.O_APPEND | os.O_CREATE
	info, err := root.Lstat(name)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if info != nil {
		if !info.Mode().IsRegular() {
			return errors.New("audit file: current log is not a regular file")
		}
		if info.Size() >= p.config.MaxFileSize {
			name = fmt.Sprintf("%s-%d-%s.ndjson", base, when.UnixMilli(), record.ID)
			mode |= os.O_EXCL
		}
	}
	file, err := root.OpenFile(name, mode, 0600)
	if err != nil {
		return err
	}
	_, err = file.Write(line)
	if err == nil {
		err = file.Sync()
	}
	return errors.Join(err, file.Close())
}

func matches(record audit.Record, query audit.Query) bool {
	return (query.Actor == "" || query.Actor == record.Actor) &&
		(query.Action == "" || query.Action == record.Action) &&
		(query.Resource == "" || query.Resource == record.Resource) &&
		(query.ResourceID == "" || query.ResourceID == auditwire.Optional(record.ResourceID)) &&
		(query.StartDate.IsZero() || !record.Timestamp.Before(query.StartDate)) &&
		(query.EndDate.IsZero() || !record.Timestamp.After(query.EndDate))
}

func (p *Provider) records(ctx context.Context, query audit.Query) ([]audit.Record, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	root, err := os.OpenRoot(p.config.Directory)
	if errors.Is(err, fs.ErrNotExist) {
		return []audit.Record{}, nil
	}
	if err != nil {
		return nil, err
	}
	defer root.Close()
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return nil, err
	}
	var records []audit.Record
	for i := len(entries) - 1; i >= 0; i-- {
		entry := entries[i]
		if !entry.Type().IsRegular() || !strings.HasPrefix(entry.Name(), p.config.FilePrefix) || !strings.HasSuffix(entry.Name(), ".ndjson") {
			continue
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		file, err := root.Open(entry.Name())
		if err != nil {
			continue
		}
		values := readRecords(ctx, file, query)
		_ = file.Close()
		records = append(records, values...)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	slices.SortStableFunc(records, func(a, b audit.Record) int { return b.Timestamp.Compare(a.Timestamp) })
	return records, nil
}

func readRecords(ctx context.Context, input io.Reader, query audit.Query) []audit.Record {
	var result []audit.Record
	reader := bufio.NewReader(input)
	for ctx.Err() == nil {
		line, err := reader.ReadBytes('\n')
		if len(bytes.TrimSpace(line)) != 0 {
			var record audit.Record
			if err := json.Unmarshal(line, &record); err != nil || record.Timestamp.IsZero() {
				break
			}
			if matches(record, query) {
				result = append(result, record)
			}
		}
		if err != nil {
			break
		}
	}
	return result
}

func (p *Provider) Query(ctx context.Context, query audit.Query) (audit.Page, error) {
	query = auditwire.Normalize(query)
	records, err := p.records(ctx, query)
	if err != nil {
		return audit.Page{}, err
	}
	page, exists := auditwire.Page(query, int64(len(records)))
	if exists {
		offset := (query.Page - 1) * query.PerPage
		page.Data = records[offset : offset+min(query.PerPage, len(records)-offset)]
	}
	return page, nil
}

func (p *Provider) Export(ctx context.Context, query audit.Query, format audit.Format) ([]byte, error) {
	records, err := p.records(ctx, query)
	if err != nil {
		return nil, err
	}
	return auditwire.Export(records, format)
}
