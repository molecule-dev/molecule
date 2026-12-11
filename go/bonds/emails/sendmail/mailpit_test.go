package sendmail

import (
	"context"
	"crypto/rand"
	"net"
	"net/mail"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

func TestSendmailMailpitLive(t *testing.T) {
	address, container := os.Getenv("MOLECULE_TEST_MAILPIT_URL"), os.Getenv("MOLECULE_TEST_MAILPIT_CONTAINER")
	if address == "" || container == "" {
		t.Skip("provide the local Mailpit API URL and Docker container")
	}
	endpoint, err := url.Parse(address)
	if err != nil || endpoint.Scheme != "http" || !net.ParseIP(endpoint.Hostname()).IsLoopback() ||
		!regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]*$`).MatchString(container) {
		t.Fatal("the sendmail test requires a scoped local Mailpit service")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	image, err := exec.CommandContext(ctx, "docker", "inspect", "--format", "{{.Config.Image}}", container).Output()
	if err != nil || !strings.HasPrefix(strings.TrimSpace(string(image)), "axllent/mailpit:") {
		t.Fatal("the configured container is not the local Mailpit service")
	}
	path := filepath.Join(t.TempDir(), "go-sendmail-mailpit")
	const command = `#!/bin/sh
exec docker exec -i "$MOLECULE_TEST_MAILPIT_CONTAINER" /mailpit sendmail -S 127.0.0.1:1025 "$@"
`
	if err := os.WriteFile(path, []byte(command), 0700); err != nil {
		t.Fatal(err)
	}
	provider, err := New(Config{Path: path, Timeout: 10 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	subject := "go-sendmail-" + strings.ToLower(rand.Text())
	message := emails.Message{From: mail.Address{Address: "go-from@example.test"},
		To: []mail.Address{{Address: "go-sendmail-inbox@example.test"}}, BCC: []mail.Address{{Address: "go-sendmail-copy@example.test"}},
		Subject: subject, Text: "Go sendmail plain text", HTML: "<p>Go sendmail HTML</p>"}
	result, err := provider.SendMail(ctx, message)
	if err != nil || len(result.Accepted) != 2 || len(result.Rejected) != 0 || result.MessageID == "" {
		t.Fatalf("the real sendmail process did not accept the scoped envelope: %v", err)
	}
	client, err := nethttp.New(nethttp.Config{BaseURL: address, RejectRedirects: true})
	if err != nil {
		t.Fatal("could not connect to the local Mailpit API")
	}
	var id string
	for attempt := 0; attempt < 20 && id == ""; attempt++ {
		list, _, err := httpclient.JSON[struct {
			Messages []struct{ ID, Subject string }
		}](ctx, client,
			httpclient.Request{URL: "/api/v1/search", Query: url.Values{"query": {"subject:" + subject}}})
		if err != nil {
			t.Fatal("could not locate the scoped Mailpit fixture")
		}
		for _, item := range list.Messages {
			if item.Subject == subject {
				id = item.ID
				break
			}
		}
		if id == "" {
			time.Sleep(50 * time.Millisecond)
		}
	}
	if id == "" {
		t.Fatal("the queued sendmail message did not reach Mailpit")
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if result, err := client.Do(cleanup, httpclient.Request{Method: "DELETE", URL: "/api/v1/messages", Body: map[string][]string{"IDs": {id}}}); err != nil || result.Status < 200 || result.Status >= 300 {
			t.Error("could not remove the scoped Mailpit message")
		}
	})
	observed, _, err := httpclient.JSON[struct{ Text, HTML string }](ctx, client, httpclient.Request{URL: "/api/v1/message/" + url.PathEscape(id)})
	if err != nil || strings.TrimSpace(observed.Text) != message.Text || strings.TrimSpace(observed.HTML) != message.HTML {
		t.Fatal("Mailpit did not receive both sendmail MIME alternatives")
	}
}
