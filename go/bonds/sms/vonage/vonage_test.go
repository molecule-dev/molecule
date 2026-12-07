package vonage

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/sms"
)

func TestVonageSMSProtocol(t *testing.T) {
	const recipient = "+15005550006"
	const callback = "https://example.com/go-sms-callback"
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Method != http.MethodPost || r.URL.Path != "/sms/json" || r.ParseForm() != nil ||
			r.Form.Get("api_key") != "go-fixture-account" || r.Form.Get("api_secret") != "go-fixture-auth" ||
			r.Form.Get("from") != "GoFixture" || r.Form.Get("to") != recipient {
			t.Error("Vonage did not send its documented SMS form")
		}
		switch r.Form.Get("text") {
		case "go-callback":
			if r.Form.Get("callback") != callback || r.Form.Get("status-report-req") != "true" {
				t.Error("Vonage did not enable delivery callbacks")
			}
			_, _ = io.WriteString(w, `{"messages":[{"message-id":"go-vonage","status":"0"}]}`)
		case "go-rejected":
			_, _ = io.WriteString(w, `{"messages":[{"status":"29","error-text":"go-fixture-sensitive-message"}]}`)
		default:
			_, _ = io.WriteString(w, `{"messages":[{"messageId":"go-normalized","status":"0","to":"+15005550006"}]}`)
		}
	}))
	defer server.Close()
	p, err := New(Config{BaseURL: server.URL, APIKey: "go-fixture-account", APISecret: "go-fixture-auth", DefaultFrom: "GoFixture"})
	if err != nil {
		t.Fatal(err)
	}
	result, err := p.Send(t.Context(), recipient, "go-callback", sms.Options{CallbackURL: callback})
	if err != nil || result.Status != sms.Queued || result.ID != "go-vonage" || result.To != recipient {
		t.Fatal("Vonage raw message identifier did not become the expected receipt")
	}
	if _, err := p.Send(t.Context(), recipient, "go-scheduled", sms.Options{ScheduledAt: time.Now()}); !errors.Is(err, sms.ErrScheduling) {
		t.Fatal("Vonage accepted unsupported scheduled sending")
	}
	var rejected *Rejected
	if _, err := p.Send(t.Context(), recipient, "go-rejected", sms.Options{}); !errors.As(err, &rejected) || rejected.Code != 29 ||
		strings.Contains(err.Error(), "go-fixture-sensitive-message") {
		t.Fatal("Vonage rejection did not return its safe error code")
	}
	batch := p.SendBulk(t.Context(), []sms.Message{{To: recipient, Message: "go-rejected"}, {To: recipient, Message: "go-ok"}})
	if batch.Failed != 1 || batch.Successful != 1 || batch.Results[1].ID != "go-normalized" {
		t.Fatal("Vonage bulk did not continue after an individual rejection")
	}
	if _, err := p.GetStatus(t.Context(), "go-vonage"); !errors.Is(err, sms.ErrStatusPolling) || hits.Load() != 4 {
		t.Fatal("Vonage status or invalid requests reached the transport")
	}
}
