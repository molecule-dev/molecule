package conformance

import (
	"bytes"
	"encoding/csv"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	auditdatabase "github.com/molecule-dev/molecule/go/bonds/audit/database"
	auditfile "github.com/molecule-dev/molecule/go/bonds/audit/file"
	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/audit"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

var initial = time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC)

func TestSQLiteAuditDatabase(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-audit.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite audit database")
	}
	databaseAudit(t, pool)
}

func TestPostgreSQLAuditDatabase(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL audit database")
	}
	databaseAudit(t, pool)
}

func databaseAudit(t *testing.T, pool database.Pool) {
	t.Cleanup(func() { _ = pool.Close() })
	now := initial
	store := pool.(database.Stores).DataStore()
	provider, err := auditdatabase.New(auditdatabase.Config{Store: store, TableName: "go_audit_test", Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	for _, migration := range provider.Migration() {
		if _, err := pool.Exec(t.Context(), migration); err != nil {
			t.Fatal("audit migration could not be applied")
		}
	}
	verifyAudit(t, provider, &now)
	if _, err := auditdatabase.New(auditdatabase.Config{Store: store, TableName: `bad"name`}); err == nil {
		t.Fatal("database provider accepted an invalid table identifier")
	}
}

func TestFileAuditContract(t *testing.T) {
	now := initial
	path := t.TempDir()
	provider, err := auditfile.New(auditfile.Config{Directory: path, MaxFileSize: 1, FilePrefix: "go-audit", Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	verifyAudit(t, provider, &now)
	entries, err := os.ReadDir(path)
	if err != nil || len(entries) != 3 {
		t.Fatalf("audit rotation lost files or appended to the full log: %d", len(entries))
	}
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil || info.Mode().Perm() != 0600 || !strings.HasPrefix(entry.Name(), "go-audit-") || !strings.HasSuffix(entry.Name(), ".ndjson") {
			t.Fatal("new audit logs did not have private permissions and predictable naming")
		}
	}
	if _, err := auditfile.New(auditfile.Config{Directory: path, FilePrefix: "../go-parent"}); err == nil {
		t.Fatal("audit provider accepted an escaping file stem")
	}
}

func TestFileAuditConcurrentAppend(t *testing.T) {
	path := t.TempDir()
	config := auditfile.Config{Directory: path, FilePrefix: "go-audit", Clock: func() time.Time { return initial }}
	first, _ := auditfile.New(config)
	second, _ := auditfile.New(config)
	var group sync.WaitGroup
	for i := range 32 {
		group.Go(func() {
			providers := []*auditfile.Provider{first, second}
			if err := providers[i%2].Log(t.Context(), audit.Entry{Actor: "go-test", Action: "go-record", Resource: "go-log"}); err != nil {
				t.Error("parallel audit append failed")
			}
		})
	}
	group.Wait()
	page, err := second.Query(t.Context(), audit.Query{PerPage: 32})
	if err != nil || page.Total != 32 || len(page.Data) != 32 {
		t.Fatal("concurrent provider instances lost or corrupted an audit record")
	}
}

func verifyAudit(t *testing.T, provider audit.Provider, now *time.Time) {
	t.Helper()
	registry := new(bond.Registry)
	if err := bond.Register[audit.Provider](registry, audit.Category, provider); err != nil {
		t.Fatal("audit provider could not bind")
	}
	active, ok := bond.Get[audit.Provider](registry, audit.Category)
	if !ok {
		t.Fatal("audit lookup did not return its provider interface")
	}
	resourceID := "go-subject"
	for _, entry := range []audit.Entry{
		{Actor: "go-one", Action: "go-create", Resource: "go-object", ResourceID: &resourceID,
			Details: map[string]json.RawMessage{"message": json.RawMessage(`"go-comma, quote \" and newline\n"`)}},
		{Actor: "go-two", Action: "go-update", Resource: "go-object", ResourceID: &resourceID},
		{Actor: "go-two", Action: "go-create", Resource: "go-second"},
	} {
		if err := active.Log(t.Context(), entry); err != nil {
			t.Fatal("audit entry was rejected")
		}
		*now = now.Add(time.Hour)
	}
	page, err := active.Query(t.Context(), audit.Query{Page: 2, PerPage: 2})
	if err != nil || page.Total != 3 || page.TotalPages != 2 || page.Page != 2 || len(page.Data) != 1 || page.Data[0].Actor != "go-one" {
		t.Fatal("audit pagination did not count and order all matching records")
	}
	filter := audit.Query{Actor: "go-two", Action: "go-update", Resource: "go-object", ResourceID: resourceID,
		StartDate: initial.Add(time.Hour), EndDate: initial.Add(time.Hour)}
	page, err = active.Query(t.Context(), filter)
	if err != nil || page.Total != 1 || page.PerPage != 20 || len(page.Data) != 1 || !page.Data[0].Timestamp.Equal(filter.StartDate) {
		t.Fatal("audit filters did not include the exact timestamp boundary")
	}
	jsonData, err := active.Export(t.Context(), audit.Query{ResourceID: resourceID, Page: 2, PerPage: 1}, audit.JSON)
	var exported []audit.Record
	if err != nil || json.Unmarshal(jsonData, &exported) != nil || len(exported) != 2 || exported[1].Details == nil || bytes.HasSuffix(jsonData, []byte{'\n'}) {
		t.Fatal("audit JSON export ignored filters, lost fields, or applied view pagination")
	}
	csvData, err := active.Export(t.Context(), audit.Query{Actor: "go-one"}, audit.CSV)
	table, readErr := csv.NewReader(bytes.NewReader(csvData)).ReadAll()
	if err != nil || readErr != nil || len(table) != 2 || table[1][1] != "go-one" || table[1][8] != "2026-12-07T18:00:00.000Z" || !strings.Contains(table[1][5], "go-comma,") {
		t.Fatal("audit CSV output did not produce parseable quoted fields with the ISO timestamp")
	}
	if _, err := active.Export(t.Context(), audit.Query{}, audit.Format("binary")); err == nil {
		t.Fatal("audit export accepted an unsupported format")
	}
}
