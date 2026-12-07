package file

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/paracrine"
)

func TestParacrineCLIUsesSharedStore(t *testing.T) {
	ctx := t.Context()
	root := privateTestDir(t)
	provider := openTestStore(t, root, nil)
	config := Config{RootDir: root}
	original := mustSend(t, provider, paracrine.SendInput{From: "go-provider", To: "go-cli", Body: "go-provider-body"})
	run := func(args ...string) []string {
		t.Helper()
		lines, err := RunCLI(ctx, args, config)
		if err != nil {
			t.Fatal(err)
		}
		return lines
	}
	out := run("send", "--from", "go-cli", "--to", "go-provider", "--subject", "go-example", "--thread", original.ID, "--", "--literal-body", "plain")
	var sent paracrine.Message
	if len(out) != 1 || json.Unmarshal([]byte(out[0]), &sent) != nil || sent.ThreadID == nil || *sent.ThreadID != original.ID ||
		sent.Body != "--literal-body plain" || sent.Subject == nil || *sent.Subject != "go-example" {
		t.Fatal("CLI send failed to preserve the body, subject or thread")
	}
	visible, err := provider.Receive(ctx, paracrine.Query{For: "go-provider"})
	if err != nil || len(visible) != 1 || visible[0].ID != sent.ID {
		t.Fatal("CLI and the API provider did not share the mailbox")
	}
	out = run("recv", "--for", "go-cli", "--unread", "--text")
	if len(out) != 1 || !strings.Contains(out[0], "go-provider -> go-cli\ngo-provider-body") {
		t.Fatal("human-readable receive omitted sender or body")
	}
	if out := run("reads", original.ID); !slices.Equal(out, []string{"[]"}) {
		t.Fatal("CLI created an implicit receipt")
	}
	if out := run("ack", "--for", "go-cli", original.ID); !slices.Equal(out, []string{"acked 1 message(s) for go-cli"}) {
		t.Fatal("CLI did not acknowledge one message")
	}
	if out := run("recv", "--for", "go-cli", "--unread"); !slices.Equal(out, []string{"[]"}) {
		t.Fatal("CLI receipt did not filter unread messages")
	}
	if out := run("reads", original.ID, "--text"); len(out) != 1 || !strings.HasPrefix(out[0], "read by go-cli at ") {
		t.Fatal("CLI did not expose the durable receipt")
	}
	if out := run("status"); !slices.Equal(out, []string{`{"unreadableLegacyFiles":[]}`}) {
		t.Fatal("CLI did not report clean legacy status")
	}
	for _, invalid := range [][]string{nil, {"unknown"}, {"send", "--from"}, {"ack", "--for", "go-cli"}, {"reads", "one", "two"}} {
		if _, err := RunCLI(ctx, invalid, config); !errors.Is(err, ErrUsage) {
			t.Fatal("invalid command did not report usage")
		}
	}
}
