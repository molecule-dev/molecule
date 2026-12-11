package file

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/paracrine"
)

func writeFixture(t *testing.T, root, relative, body string) string {
	t.Helper()
	filename := filepath.Join(root, relative)
	if err := os.MkdirAll(filepath.Dir(filename), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filename, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return filename
}

func TestParacrineLegacyImportAndRetry(t *testing.T) {
	root := privateTestDir(t)
	clock := time.Now().UTC().Truncate(time.Millisecond)
	now := func() time.Time { return clock }
	if err := os.MkdirAll(filepath.Join(root, "pending", "go-reader"), 0o700); err != nil {
		t.Fatal(err)
	}
	const original = `{"id":"go-old","from":"go-writer","to":"go-reader","body":"go-original","sentAt":"2026-12-06T22:00:00.000Z"}`
	writeFixture(t, root, "messages/go-reader/go-old.json", original)
	writeFixture(t, root, "messages/*/go-broadcast.json", `{"id":"go-broadcast","from":"go-writer","to":"*","body":"go-broadcast","sentAt":"2026-12-06T22:00:01.000Z"}`)
	writeFixture(t, root, "messages/go-reader/go-wrong.json", `{"id":"go-wrong","from":"go-writer","to":"go-other","body":"go-wrong","sentAt":"2026-12-06T22:00:02.000Z"}`)
	writeFixture(t, root, "reads/go-old/go-reader.json", "{}")
	writeFixture(t, root, "reads/go-old/go-reader.delivered.json", `{"at":"go-legacy-receipt"}`)
	const partialPath = "messages/go-reader/go-pending.json"
	part := writeFixture(t, root, partialPath, `{"from":`)
	if store, err := Open(t.Context(), Config{RootDir: root, Clock: now}); err == nil {
		store.Close()
		t.Fatal("fresh partial JSON was silently consumed")
	}
	if _, err := os.Stat(part); err != nil {
		t.Fatal("fresh partial JSON was moved before its writer could finish")
	}
	const recovered = `{"id":"go-pending","from":"go-writer","to":"go-reader","body":"go-complete","sentAt":"2026-12-06T22:00:02.000Z"}`
	writeFixture(t, root, partialPath, recovered)
	const corrupt = `{go-broken}`
	broken := writeFixture(t, root, "reads/go-old/go-corrupt.json", corrupt)
	aged := clock.Add(-2 * time.Minute)
	if err := os.Chtimes(broken, aged, aged); err != nil {
		t.Fatal(err)
	}
	recoveredRename := writeFixture(t, root, "legacy-unreadable/messages/go-reader/go-crash.json", "go-crashed-copy")
	store := openTestStore(t, root, now)
	messages, err := store.Receive(t.Context(), paracrine.Query{For: "go-reader"})
	if err != nil || len(messages) != 3 || messages[0].Body != "go-original" || messages[1].Body != "go-broadcast" || messages[2].Body != "go-complete" {
		t.Fatalf("valid messages were lost after retry: %v", err)
	}
	reads, err := store.Reads(t.Context(), "go-old")
	if err != nil || len(reads) != 2 || reads[0].By != "go-reader" || reads[0].At != "2026-12-06T22:00:00.000Z" ||
		reads[1].By != "go-reader.delivered" || reads[1].At != "go-legacy-receipt" {
		t.Fatal("legacy receipts were not preserved as exact reader identities")
	}
	if ids, err := store.Pending(t.Context(), "go-reader"); err != nil || !slices.Equal(ids, []string{"go-broadcast.json", "go-pending.json"}) {
		t.Fatal("import did not reconcile pending deliveries with read receipts")
	}
	retained := filepath.Join(root, "legacy-unreadable", "reads", "go-old", "go-corrupt.json")
	status, err := store.Status(t.Context())
	if err != nil || !slices.Equal(status.UnreadableLegacyFiles, []string{recoveredRename, retained}) {
		t.Fatalf("legacy quarantine and crash-recovery status were lost: %v", err)
	}
	if body, err := os.ReadFile(retained); err != nil || string(body) != corrupt {
		t.Fatal("malformed legacy bytes were discarded")
	}
	if _, err := os.Stat(broken); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("malformed legacy file remained in active reads")
	}
	legacy := filepath.Join(root, "messages", "go-reader", "go-old.json")
	if body, err := os.ReadFile(legacy); err != nil || string(body) != original {
		t.Fatal("valid legacy files were changed")
	}
	writeFixture(t, root, "messages/go-reader/go-postmigration.json", `{"id":"go-postmigration","from":"go-writer","to":"go-reader","body":"go-old-message","sentAt":"2026-12-06T22:00:03.000Z"}`)
	other := openTestStore(t, root, now)
	if messages, err := other.Receive(t.Context(), paracrine.Query{For: "go-reader"}); err != nil || len(messages) != 3 {
		t.Fatalf("the completion marker did not prevent re-import: %v", err)
	}
}

func TestParacrineLegacyQuarantineDoesNotOverwrite(t *testing.T) {
	root := privateTestDir(t)
	old := time.Now().Add(-time.Hour)
	const originalBody = "go-old-bad"
	const retainedBody = "go-different-bad"
	source := writeFixture(t, root, "reads/go-id/go-agent.json", originalBody)
	dest := writeFixture(t, root, "legacy-unreadable/reads/go-id/go-agent.json", retainedBody)
	if err := os.Chtimes(source, old, old); err != nil {
		t.Fatal(err)
	}
	if store, err := Open(t.Context(), Config{RootDir: root}); err == nil {
		store.Close()
		t.Fatal("migration overwrote a different retained file")
	}
	for path, want := range map[string]string{source: originalBody, dest: retainedBody} {
		data, err := os.ReadFile(path)
		if err != nil || string(data) != want {
			t.Fatal("migration altered a conflicting source")
		}
	}
}
