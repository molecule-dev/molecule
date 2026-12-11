package csv

import (
	"encoding/xml"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/importexport"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/sheetfmt"
)

func TestSQLiteImportExport(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-import-export.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite import fixture")
	}
	verifyImportExport(t, pool)
}

func TestPostgreSQLImportExport(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL import fixture")
	}
	verifyImportExport(t, pool)
}

func verifyImportExport(t *testing.T, pool database.Pool) {
	t.Helper()
	t.Cleanup(func() { _ = pool.Close() })
	ctx := t.Context()
	const table = "go_import_records"
	if _, err := pool.Exec(ctx, `CREATE TABLE "go_import_records" ("id" TEXT PRIMARY KEY, "title" TEXT, "rank" TEXT, "value" TEXT)`); err != nil {
		t.Fatal("could not prepare SQL import table")
	}
	provider, err := New(Config{Store: pool.(database.Stores).DataStore(), Delimiter: ';', MaxExportRows: 10, MaxImportRows: 5, MaxImportBytes: 1024})
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if err := bond.Register[importexport.Provider](registry, importexport.Category, provider); err != nil {
		t.Fatal(err)
	}
	active, ok := bond.Get[importexport.Provider](registry, importexport.Category)
	if !ok {
		t.Fatal("import/export provider did not bind")
	}
	progress := []int{}
	data := `external;summary;rank
go-first;"go-quoted;title";001
go-second;"go-multi
line";002
go-first;go-duplicate;003
go-skip;go-skip;004
go-empty;;005`
	result, err := active.ImportCSV(ctx, table, strings.NewReader(data), importexport.ImportOptions{Mapping: map[string]string{"external": "id", "summary": "title"},
		SkipDuplicates: true, BatchSize: 2, ValidateRow: func(row database.Record) bool { return row["id"] != "go-skip" },
		OnProgress: func(state importexport.Progress) { progress = append(progress, state.Percentage) }})
	if err != nil || result.TotalRows != 5 || result.ImportedRows != 3 || result.SkippedRows != 2 || len(result.Errors) != 0 || len(progress) != 3 || progress[0] != 40 || progress[2] != 100 {
		t.Fatalf("mapped CSV import, validation, duplicate handling or progress failed: %+v %v", result, err)
	}
	if job, err := active.JobStatus(ctx, result.JobID); err != nil || job.Status != importexport.Completed || job.Result == nil || job.Result.ImportedRows != 3 {
		t.Fatal("a completed import was missing its result")
	}
	result, err = active.ImportJSON(ctx, table, []any{database.Record{"id": "go-json", "title": "  =1+1", "rank": "003"}, map[string]any{"id": "go-json"}}, importexport.ImportOptions{})
	if err != nil || result.ImportedRows != 1 || result.SkippedRows != 1 || len(result.Errors) != 1 || result.Errors[0].Row != 2 {
		t.Fatal("JSON import did not preserve duplicate row reporting")
	}
	query := importexport.ExportQuery{Columns: []string{"id", "title", "rank"},
		Filters: []importexport.Filter{{Field: "rank", Operator: importexport.Between, Value: [2]string{"002", "003"}}},
		OrderBy: []importexport.Order{{Field: "rank", Direction: "asc"}}}
	rows, err := active.ExportJSON(ctx, table, query)
	if err != nil || len(rows) != 2 || rows[0]["id"] != "go-second" || rows[0]["title"] != "go-multi\nline" || rows[1]["id"] != "go-json" {
		t.Fatal("range, projection, ordering or multiline data changed during JSON export")
	}
	csv, err := active.ExportCSV(ctx, table, query)
	if err != nil || string(csv) != "id;title;rank\ngo-second;\"go-multi\nline\";002\ngo-json;'  =1+1;003" {
		t.Fatal("CSV export did not quote multiline or literal spreadsheet cells safely")
	}
	excel, err := active.ExportExcel(ctx, table, query)
	var workbook struct{ XMLName xml.Name }
	if err != nil || xml.Unmarshal(excel, &workbook) != nil || workbook.XMLName.Local != "Workbook" || !strings.Contains(string(excel), `ss:Type="String">  =1+1</Data>`) {
		t.Fatal("Excel export was malformed or promoted a text cell to a formula")
	}
	if result, err = active.ImportCSV(ctx, table, strings.NewReader(strings.Repeat("a", 1025)), importexport.ImportOptions{}); !errors.Is(err, ErrByteLimit) {
		t.Fatal("oversized CSV did not fail before writes")
	}
	if state, err := active.JobStatus(ctx, result.JobID); err != nil || state.Status != importexport.Failed {
		t.Fatal("failed size check did not produce a durable in-process status")
	}
	if _, err := active.ImportJSON(ctx, table, make([]any, 6), importexport.ImportOptions{}); !errors.Is(err, ErrRowLimit) {
		t.Fatal("too many JSON rows were accepted")
	}
	if _, err := active.ImportCSV(ctx, table, strings.NewReader("id;id\ngo-x;go-y"), importexport.ImportOptions{}); err == nil {
		t.Fatal("duplicate headers could overwrite explicitly supplied data")
	}
	if state, err := active.JobStatus(ctx, "go-unknown"); err != nil || state.Status != importexport.Pending {
		t.Fatal("unknown import job lost its default status")
	}
}

func TestCSVDoesNotEscapeGenuineNumbers(t *testing.T) {
	rows := []database.Record{{"string": "-2.50", "number": -3, "literal": "+go-label"}}
	columns := []string{"string", "number", "literal"}
	csv, err := sheetfmt.CSV(rows, columns, ',')
	if err != nil || string(csv) != "string,number,literal\n-2.50,-3,'+go-label" {
		t.Fatal("literal spreadsheet safety corrupted numeric values")
	}
	if excel := sheetfmt.Excel(rows, columns, "Sheet1"); !strings.Contains(string(excel), `ss:Type="Number">-3</Data>`) {
		t.Fatal("Excel lost the numeric field type")
	}
}
