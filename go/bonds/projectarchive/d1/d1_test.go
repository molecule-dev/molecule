package d1

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/projectarchive/dumptool"
	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

func TestD1SnapshotWranglerContract(t *testing.T) {
	ctx := t.Context()
	work := t.TempDir()
	const fixtureSQL = "CREATE TABLE go_fixture (name TEXT);\nINSERT INTO go_fixture VALUES ('go-row');\n"
	var commands []string
	var writeEmpty bool
	driver := func(_ context.Context, command dumptool.Invocation) error {
		operation := command.Args[1]
		commands = append(commands, operation)
		if command.Program != "go-wrangler" || len(command.Args) != 10 || command.Args[0] != "d1" || command.Args[2] != "go-db" ||
			command.Args[3] != "--remote" || !slices.Contains(command.Environment, "CLOUDFLARE_API_TOKEN=go-token") ||
			!slices.Contains(command.Environment, "CLOUDFLARE_ACCOUNT_ID=go-account") || strings.Contains(strings.Join(command.Args, " "), "go-token") {
			t.Error("Wrangler action did not isolate its target and credentials")
		}
		member := command.Args[len(command.Args)-1]
		switch operation {
		case "export":
			if !slices.Contains(command.Args, "--output") {
				t.Error("Wrangler export has no output path")
			}
			result := fixtureSQL
			if writeEmpty {
				result = ""
			}
			return os.WriteFile(member, []byte(result), 0600)
		case "execute":
			if !slices.Contains(command.Args, "--file") || command.Stdin != nil {
				t.Error("Wrangler restore did not pass the verified archive file")
			}
			data, err := os.ReadFile(member)
			if err != nil || string(data) != fixtureSQL {
				t.Error("restore file changed")
			}
			return err
		default:
			return dumptool.ErrDriver
		}
	}
	configured := []string{"go-db"}
	provider, err := New(Config{Wrangler: "go-wrangler", Environment: "go-test", AccountID: "go-account", APIToken: "go-token",
		ConfigFile: filepath.Join(work, "wrangler.toml"), Run: driver,
		DatabaseNames: func(context.Context, string) ([]string, error) { return configured, nil }})
	if err != nil {
		t.Fatal(err)
	}
	input := projectarchive.ExternalCaptureInput{ProjectID: "go-archive", WorkDir: work}
	result, err := provider.Capture(ctx, input)
	if err != nil || len(result.Records) != 1 || len(result.Parts) != 1 || result.Parts[0].Path != "database/d1/go-db.sql" || string(result.Parts[0].Content) != fixtureSQL {
		t.Fatalf("D1 export did not return the expected project part: %v", err)
	}
	file := filepath.Join(work, "go-restore.sql")
	if err := os.WriteFile(file, result.Parts[0].Content, 0600); err != nil {
		t.Fatal(err)
	}
	restore := projectarchive.ExternalRestoreInput{ProjectID: "go-archive", Records: result.Records, PartPath: func(string) (string, error) { return file, nil }}
	if err := provider.Restore(ctx, restore); err != nil || !slices.Equal(commands, []string{"export", "execute"}) {
		t.Fatalf("D1 exact restore routing failed: %v", err)
	}
	restore.Records = append(restore.Records, projectarchive.ExternalRecord{Kind: Kind, ID: "go-unknown", Part: "database/d1/go-unknown.sql"})
	if err := provider.Restore(ctx, restore); !errors.Is(err, projectarchive.ErrInput) || len(commands) != 2 {
		t.Fatal("unknown database was detected after mutating a valid one")
	}
	writeEmpty = true
	if _, err := provider.Capture(ctx, input); !errors.Is(err, dumptool.ErrData) {
		t.Fatal("missing Wrangler output was treated as an empty snapshot")
	}
	configured = nil
	if _, err := provider.Capture(ctx, input); !errors.Is(err, projectarchive.ErrInput) {
		t.Fatal("D1 inferred an empty project from an absent declaration")
	}
}

func TestD1LocalSnapshotRestoresThroughWrangler(t *testing.T) {
	wrangler := os.Getenv("MOLECULE_TEST_ARCHIVE_D1_WRANGLER")
	if wrangler == "" {
		t.Skip("requires the pinned Wrangler CLI")
	}
	const name = "go-d1-archive"
	const config = `name = "go-d1-archive-fixture"
compatibility_date = "2025-09-01"

[[d1_databases]]
binding = "GO_DB"
database_name = "go-d1-archive"
database_id = "00000000-0000-4000-8000-000000000001"
`
	providerAt := func(directory string) (*Provider, string) {
		t.Helper()
		path := filepath.Join(directory, "wrangler.toml")
		if err := os.WriteFile(path, []byte(config), 0600); err != nil {
			t.Fatal(err)
		}
		provider, err := New(Config{Wrangler: wrangler, ConfigFile: path, Local: true,
			AccountID: "go-unused-account", APIToken: "go-unused-token",
			DatabaseNames: func(_ context.Context, project string) ([]string, error) {
				if project != "go-d1-archive-project" {
					return nil, errors.New("unrecognized fixture project")
				}
				return []string{name}, nil
			},
			Run: func(ctx context.Context, invocation dumptool.Invocation) error {
				if invocation.Directory != directory || !slices.Contains(invocation.Args, "--local") ||
					!slices.Equal(invocation.Environment, []string{"CI=1", "WRANGLER_SEND_METRICS=false"}) {
					t.Error("Wrangler was given an unrelated working directory or credential")
					return dumptool.ErrDriver
				}
				return dumptool.Run(ctx, invocation)
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		return provider, path
	}
	runSQL := func(configFile, sql string) []byte {
		t.Helper()
		var output bytes.Buffer
		command := dumptool.Invocation{Program: wrangler, Directory: filepath.Dir(configFile),
			Args:        []string{"d1", "execute", name, "--local", "--config", configFile, "--command", sql, "--json"},
			Environment: []string{"CI=1", "WRANGLER_SEND_METRICS=false"}, Stdout: &output}
		if err := dumptool.Run(t.Context(), command); err != nil {
			t.Fatal("fixture SQL failed in the isolated local D1 store")
		}
		return output.Bytes()
	}
	source, sourceConfig := providerAt(t.TempDir())
	runSQL(sourceConfig, "CREATE TABLE rows (value TEXT NOT NULL); INSERT INTO rows VALUES ('go-d1-live-row'); CREATE VIEW visible_rows AS SELECT value FROM rows;")
	target, targetConfig := providerAt(t.TempDir())
	snapshot, err := source.Capture(t.Context(), projectarchive.ExternalCaptureInput{ProjectID: "go-d1-archive-project", WorkDir: t.TempDir()})
	if err != nil || len(snapshot.Records) != 1 || len(snapshot.Parts) != 1 || !bytes.Contains(snapshot.Parts[0].Content, []byte("visible_rows")) {
		t.Fatalf("Wrangler did not capture the table and view: %v", err)
	}
	dump := filepath.Join(t.TempDir(), "go-d1-restore.sql")
	if err := os.WriteFile(dump, snapshot.Parts[0].Content, 0600); err != nil {
		t.Fatal(err)
	}
	err = target.Restore(t.Context(), projectarchive.ExternalRestoreInput{ProjectID: "go-d1-archive-project", Records: snapshot.Records,
		PartPath: func(string) (string, error) { return dump, nil }})
	if err != nil {
		t.Fatalf("Wrangler did not restore the archive into a separate D1 store: %v", err)
	}
	var answer []struct {
		Success bool
		Results []struct{ Value string }
	}
	if err := json.Unmarshal(runSQL(targetConfig, "SELECT value FROM visible_rows"), &answer); err != nil || len(answer) != 1 ||
		!answer[0].Success || len(answer[0].Results) != 1 || answer[0].Results[0].Value != "go-d1-live-row" {
		t.Fatal("the restored D1 view did not return the committed row")
	}
}
