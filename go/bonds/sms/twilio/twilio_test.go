package twilio

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/sms"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func TestTwilioSMSProtocol(t *testing.T) {
	const recipient = "+15005550006"
	const callback = "https://example.com/go-sms-callback"
	var sends atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, password, valid := r.BasicAuth()
		if !valid || user != "go-fixture-account" || password != "go-fixture-auth" {
			t.Error("Twilio did not sign the account request")
		}
		switch r.URL.Path {
		case "/2010-04-01/Accounts/go-fixture-account/Messages.json":
			if r.Method != http.MethodPost || r.ParseForm() != nil {
				t.Error("Twilio did not send a POST form")
			}
			call := sends.Add(1)
			if r.Form.Get("To") != recipient || r.Form.Get("From") != "+15005550001" {
				t.Error("Twilio send omitted sender or recipient")
			}
			if call == 1 && (r.Form.Get("ScheduleType") != "fixed" || r.Form.Get("SendAt") == "" ||
				r.Form.Get("MessagingServiceSid") != "go-fixture-service" || r.Form.Get("StatusCallback") != callback) {
				t.Error("Twilio did not send scheduling and callback fields")
			}
			if r.Form.Get("Body") == "go-denied" {
				w.WriteHeader(400)
				_, _ = io.WriteString(w, `{"message":"go-fixture-sensitive-message"}`)
				return
			}
			w.WriteHeader(201)
			_, _ = io.WriteString(w, `{"sid":"go-queued-id","status":"accepted","to":"+15005550006"}`)
		case "/2010-04-01/Accounts/go-fixture-account/Messages/go-delivered.json":
			if r.Method != http.MethodGet {
				t.Error("Twilio status did not use GET")
			}
			_, _ = io.WriteString(w, `{"sid":"go-delivered","status":"read","date_updated":"Mon, 07 Dec 2026 10:00:00 GMT"}`)
		case "/2010-04-01/Accounts/go-fixture-account/Messages/go-canceled.json":
			_, _ = io.WriteString(w, `{"sid":"go-canceled","status":"canceled","error_code":30006,"date_updated":"Mon, 07 Dec 2026 10:00:00 GMT"}`)
		default:
			t.Error("Twilio request reached an unexpected path")
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	p, err := New(Config{BaseURL: server.URL, AccountSID: "go-fixture-account", AuthToken: "go-fixture-auth",
		DefaultFrom: "+15005550001", MessagingServiceSID: "go-fixture-service"})
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if _, err := sms.Send(t.Context(), registry, recipient, "go-unconfigured", sms.Options{}); !errors.Is(err, sms.ErrUnbonded) || sends.Load() != 0 {
		t.Fatal("SMS send accepted a missing configuration")
	}
	if err := sms.SetProvider(registry, p); err != nil || !sms.HasProvider(registry) || sms.HasProvider(new(bond.Registry)) {
		t.Fatal("SMS provider did not register in just one application")
	}
	result, err := sms.Send(t.Context(), registry, recipient, "go-scheduled", sms.Options{
		ScheduledAt: time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC), CallbackURL: callback,
	})
	if err != nil || result.ID != "go-queued-id" || result.Status != sms.Queued || result.To != recipient {
		t.Fatal("Twilio queued receipt did not map to the SMS contract")
	}
	if failed, err := sms.Send(t.Context(), registry, recipient, "go-denied", sms.Options{}); err == nil ||
		strings.Contains(err.Error(), "go-fixture-sensitive-message") || failed.ID != "" {
		t.Fatal("Twilio HTTP error leaked vendor detail or returned a misleading receipt")
	}
	batch, err := sms.SendBatch(t.Context(), registry, []sms.Message{{To: recipient, Message: "go-denied"}, {To: recipient, Message: "go-delivered"}})
	if err != nil || batch.Total != 2 || batch.Failed != 1 || batch.Successful != 1 || batch.Results[0].Status != sms.Failed ||
		batch.Results[1].Status != sms.Queued {
		t.Fatal("Twilio bulk did not preserve ordered outcomes")
	}
	delivered, err := sms.GetStatus(t.Context(), registry, "go-delivered")
	if err != nil || delivered.Status != sms.Delivered || delivered.DeliveredAt.IsZero() {
		t.Fatal("Twilio read status did not retain the delivery timestamp")
	}
	canceled, err := sms.GetStatus(t.Context(), registry, "go-canceled")
	if err != nil || canceled.Status != sms.Failed || !canceled.DeliveredAt.IsZero() || canceled.Error != "Twilio error 30006" {
		t.Fatal("canceled Twilio message did not report terminal failure cleanly")
	}
	if _, err := sms.GetStatus(t.Context(), registry, "../go-other"); !errors.Is(err, sms.ErrInvalid) {
		t.Fatal("unsafe message identifier reached the transport")
	}
}

func TestTwilioSMSCredentialsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_SMS_VENDOR") != "1" {
		t.Skip("enable the read-only Twilio probe")
	}
	account, credential := os.Getenv("TWILIO_ACCOUNT_SID"), os.Getenv("TWILIO_AUTH_TOKEN")
	if !sid.MatchString(account) || credential == "" {
		t.Skip("Twilio account credentials are unavailable")
	}
	p, err := New(Config{AccountSID: account, AuthToken: credential})
	if err != nil {
		t.Fatal("could not initialize Twilio")
	}
	// The account metadata endpoint verifies authentication without sending
	// a message or reading messages from a shared sandbox.
	_, err = p.request(t.Context(), http.MethodGet, ".json", nil)
	if err != nil {
		var rejected *vendorwire.Failure
		if errors.As(err, &rejected) {
			t.Fatalf("Twilio account authentication returned HTTP %d", rejected.Status)
		}
		t.Fatal("Twilio account authentication failed")
	}
}
