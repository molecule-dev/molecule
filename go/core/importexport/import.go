// Package importexport defines database import, export and progress contracts.
package importexport

import (
	"context"
	"io"

	"github.com/molecule-dev/molecule/go/core/database"
)

const Category = "import-export"

type Operator string

const (
	Equal    Operator = "eq"
	NotEqual Operator = "neq"
	Greater  Operator = "gt"
	AtLeast  Operator = "gte"
	Less     Operator = "lt"
	AtMost   Operator = "lte"
	In       Operator = "in"
	NotIn    Operator = "notIn"
	Between  Operator = "between"
	Like     Operator = "like"
)

type Filter struct {
	Field    string
	Operator Operator
	Value    any
}
type Order struct {
	Field     string
	Direction string
}
type ExportQuery struct {
	Filters []Filter
	Columns []string
	OrderBy []Order
	Limit   *int
}

type ImportOptions struct {
	Mapping        map[string]string
	SkipDuplicates bool
	BatchSize      int
	ValidateRow    func(database.Record) bool
	OnProgress     func(Progress)
}

type RowError struct {
	Row     int    `json:"row"`
	Field   string `json:"field,omitempty"`
	Message string `json:"message"`
}

type Progress struct {
	Processed  int `json:"processed"`
	Total      int `json:"total"`
	Percentage int `json:"percentage"`
}

type Result struct {
	JobID        string     `json:"jobId"`
	TotalRows    int        `json:"totalRows"`
	ImportedRows int        `json:"importedRows"`
	SkippedRows  int        `json:"skippedRows"`
	Errors       []RowError `json:"errors"`
}

type Status string

const (
	Pending    Status = "pending"
	Processing Status = "processing"
	Completed  Status = "completed"
	Failed     Status = "failed"
)

type Job struct {
	JobID    string    `json:"jobId"`
	Status   Status    `json:"status"`
	Progress *Progress `json:"progress,omitempty"`
	Result   *Result   `json:"result,omitempty"`
	Error    string    `json:"error,omitempty"`
}

type Provider interface {
	ImportCSV(context.Context, string, io.Reader, ImportOptions) (Result, error)
	ImportJSON(context.Context, string, []any, ImportOptions) (Result, error)
	ExportCSV(context.Context, string, ExportQuery) ([]byte, error)
	ExportJSON(context.Context, string, ExportQuery) ([]database.Record, error)
	ExportExcel(context.Context, string, ExportQuery) ([]byte, error)
	JobStatus(context.Context, string) (Job, error)
}
