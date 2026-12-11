package sendmail

import (
	"net/mail"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/emails"
)

func TestSendmailEnvelopeAndMIME(t *testing.T) {
	root := t.TempDir()
	executable := filepath.Join(root, "go-sendmail")
	script := "#!/bin/sh\n" +
		"printf '%s\\n' \"$@\" > \"$GO_SENDMAIL_FIXTURE_ARGS\"\n" +
		"cat > \"$GO_SENDMAIL_FIXTURE_MIME\"\n"
	if err := os.WriteFile(executable, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	argv := filepath.Join(root, "go-argv")
	content := filepath.Join(root, "go-message")
	t.Setenv("GO_SENDMAIL_FIXTURE_ARGS", argv)
	t.Setenv("GO_SENDMAIL_FIXTURE_MIME", content)
	t.Setenv("SENDMAIL_PATH", executable)
	provider, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	from, to, cc, bcc := "go-from@example.invalid", "go-to@example.invalid", "go-cc@example.invalid", "go-bcc@example.invalid"
	message := emails.Message{
		From: mail.Address{Address: from}, To: []mail.Address{{Address: to}}, CC: []mail.Address{{Address: cc}}, BCC: []mail.Address{{Address: bcc}},
		Subject: "go subject", Text: "go MIME body", Attachments: []emails.Attachment{{Filename: "go-fixture.txt", Content: []byte("go-attachment")}},
	}
	result, err := provider.SendMail(t.Context(), message)
	if err != nil || result.MessageID == "" || result.Response != "Messages queued for delivery" ||
		!slices.Equal(result.Accepted, []string{to, cc, bcc}) || len(result.Rejected) != 0 {
		t.Fatalf("local MTA success lost its envelope recipients: %v", err)
	}
	args, err := os.ReadFile(argv)
	want := []string{"-i", "-f", from, "--", to, cc, bcc}
	if err != nil || !slices.Equal(strings.Split(strings.TrimSpace(string(args)), "\n"), want) {
		t.Fatal("sendmail did not receive one argv entry per envelope recipient")
	}
	data, err := os.ReadFile(content)
	raw := string(data)
	if err != nil || strings.Contains(raw, "\r\n") || strings.Contains(raw, bcc) ||
		!strings.Contains(raw, "Message-ID: "+result.MessageID) || !strings.Contains(raw, "go MIME body") ||
		!strings.Contains(raw, "go-fixture.txt") || !strings.Contains(raw, "Z28tYXR0YWNobWVudA==") {
		t.Fatal("sendmail MIME content lost its message, transport line endings, attachment or private BCC")
	}
}

func TestSendmailReportsOneFailurePerAttempt(t *testing.T) {
	root := t.TempDir()
	executable := filepath.Join(root, "go-fails")
	const shell = "#!/bin/sh\nprintf go-fixture-executable-diagnostic >&2\nexit 3\n"
	if err := os.WriteFile(executable, []byte(shell), 0o700); err != nil {
		t.Fatal(err)
	}
	failures := 0
	provider, err := New(Config{Path: executable, OnFailure: func() { failures++ }})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.SendMail(t.Context(), emails.Message{}); err == nil || failures != 1 {
		t.Fatal("message preparation failure was not observed")
	}
	message := emails.Message{From: mail.Address{Address: "go-from@example.invalid"}, To: []mail.Address{{Address: "go-to@example.invalid"}}, Text: "go-fixture"}
	if _, err := provider.SendMail(t.Context(), message); err == nil || failures != 2 || strings.Contains(err.Error(), "diagnostic") {
		t.Fatal("command failure was not captured as a safe error")
	}
}
