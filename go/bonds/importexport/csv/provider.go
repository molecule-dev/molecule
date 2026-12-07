// Package csv imports and exports database rows as JSON, CSV and Excel XML.
package csv

import (
	"context"
	"errors"
	"io"
	"math"
	"slices"
	"sync"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/importexport"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type Config struct {
	Store            database.DataStore
	Delimiter        rune
	DefaultBatchSize int
	MaxExportRows    int
	MaxImportBytes   int64
	MaxImportRows    int
}

type Provider struct {
	config   Config
	mu       sync.RWMutex
	jobs     map[string]importexport.Job
	finished []string
}

const completedJobLimit = 4096

var _ importexport.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Delimiter == 0 {
		config.Delimiter = ','
	}
	if config.DefaultBatchSize == 0 {
		config.DefaultBatchSize = 1000
	}
	if config.MaxExportRows == 0 {
		config.MaxExportRows = 50000
	}
	if config.MaxImportBytes == 0 {
		config.MaxImportBytes = 50 << 20
	}
	if config.MaxImportRows == 0 {
		config.MaxImportRows = 250000
	}
	if config.Store == nil || !utf8.ValidRune(config.Delimiter) || config.Delimiter == utf8.RuneError || config.Delimiter == '"' ||
		config.Delimiter == '\r' || config.Delimiter == '\n' || config.DefaultBatchSize < 1 || config.MaxExportRows < 1 ||
		config.MaxImportRows < 1 || config.MaxImportBytes < 1 || config.MaxImportBytes == math.MaxInt64 {
		return nil, errors.New("import/export: invalid store or limits")
	}
	return &Provider{config: config, jobs: make(map[string]importexport.Job)}, nil
}

func (p *Provider) put(job importexport.Job) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.jobs[job.JobID] = job
	if job.Status == importexport.Completed || job.Status == importexport.Failed {
		p.finished = append(p.finished, job.JobID)
		if len(p.finished) > completedJobLimit {
			delete(p.jobs, p.finished[0])
			p.finished = p.finished[1:]
		}
	}
}

func (p *Provider) JobStatus(ctx context.Context, id string) (importexport.Job, error) {
	if err := ctx.Err(); err != nil {
		return importexport.Job{}, err
	}
	p.mu.RLock()
	job, ok := p.jobs[id]
	p.mu.RUnlock()
	if !ok {
		return importexport.Job{JobID: id, Status: importexport.Pending}, nil
	}
	if job.Progress != nil {
		copy := *job.Progress
		job.Progress = &copy
	}
	if job.Result != nil {
		copy := *job.Result
		copy.Errors = slices.Clone(copy.Errors)
		job.Result = &copy
	}
	return job, nil
}

func (p *Provider) ImportCSV(ctx context.Context, table string, source io.Reader, options importexport.ImportOptions) (importexport.Result, error) {
	return p.importRows(ctx, table, options, func() ([]database.Record, error) { return parse(ctx, source, p.config) })
}

func (p *Provider) ImportJSON(ctx context.Context, table string, source []any, options importexport.ImportOptions) (importexport.Result, error) {
	return p.importRows(ctx, table, options, func() ([]database.Record, error) {
		if len(source) > p.config.MaxImportRows {
			return nil, ErrRowLimit
		}
		rows := make([]database.Record, 0, len(source))
		for _, value := range source {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			switch row := value.(type) {
			case database.Record:
				rows = append(rows, row)
			case map[string]any:
				rows = append(rows, database.Record(row))
			default:
				rows = append(rows, database.Record{"value": value})
			}
		}
		return rows, nil
	})
}

func (p *Provider) importRows(ctx context.Context, table string, options importexport.ImportOptions, load func() ([]database.Record, error)) (result importexport.Result, err error) {
	job := importexport.Job{JobID: uuid.New(), Status: importexport.Processing}
	result = importexport.Result{JobID: job.JobID, Errors: []importexport.RowError{}}
	p.put(job)
	defer func() {
		if recover() != nil {
			err = errors.New("import/export: import callback failed")
		}
		if err != nil {
			job.Status, job.Error = importexport.Failed, err.Error()
		} else {
			copy := result
			copy.Errors = slices.Clone(result.Errors)
			job.Status, job.Result = importexport.Completed, &copy
		}
		p.put(job)
	}()
	batch := options.BatchSize
	if batch == 0 {
		batch = p.config.DefaultBatchSize
	}
	if batch < 0 {
		return result, errors.New("import/export: batch size must be positive")
	}
	rows, err := load()
	if err != nil {
		return result, err
	}
	result.TotalRows = len(rows)
	for index, row := range rows {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		mapped, err := mapRow(row, options.Mapping)
		if err != nil {
			result.SkippedRows++
			result.Errors = append(result.Errors, importexport.RowError{Row: index + 1, Message: err.Error()})
		} else if options.ValidateRow != nil && !options.ValidateRow(mapped) {
			result.SkippedRows++
		} else {
			_, err = p.config.Store.Create(ctx, table, mapped)
			if err == nil {
				result.ImportedRows++
			} else {
				result.SkippedRows++
				var duplicate *database.UniqueViolation
				if errors.As(err, &duplicate) {
					if !options.SkipDuplicates {
						result.Errors = append(result.Errors, importexport.RowError{Row: index + 1, Message: "duplicate key"})
					}
				} else if ctx.Err() != nil {
					return result, ctx.Err()
				} else {
					result.Errors = append(result.Errors, importexport.RowError{Row: index + 1, Message: "could not import row"})
				}
			}
		}
		if processed := index + 1; processed%batch == 0 || processed == len(rows) {
			progress := importexport.Progress{Processed: processed, Total: len(rows), Percentage: int(math.Round(float64(processed) * 100 / float64(len(rows))))}
			job.Progress = &progress
			p.put(job)
			if options.OnProgress != nil {
				options.OnProgress(progress)
			}
		}
	}
	return result, nil
}

func mapRow(row database.Record, mapping map[string]string) (database.Record, error) {
	result := make(database.Record, len(row))
	for source, value := range row {
		key := source
		if named, ok := mapping[source]; ok {
			key = named
		}
		if key == "" {
			return nil, errors.New("column name is empty")
		}
		if _, found := result[key]; found {
			return nil, errors.New("column mapping resolves two inputs to the same field")
		}
		result[key] = value
	}
	return result, nil
}
