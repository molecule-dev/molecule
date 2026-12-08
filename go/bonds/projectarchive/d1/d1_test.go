package d1

import (
	"context"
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
