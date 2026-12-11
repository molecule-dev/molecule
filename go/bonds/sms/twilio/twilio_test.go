package twilio

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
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
		case "/2010-04-01/Accounts/go-fixture-account/Messages/go-twilio-date.json":
			_, _ = io.WriteString(w, `{"sid":"go-twilio-date","status":"delivered","date_updated":"Mon, 07 Dec 2026 12:30:00 +0230"}`)
		case "/2010-04-01/Accounts/go-fixture-account/Messages/go-canceled.json":
			_, _ = io.WriteString(w, `{"sid":"go-canceled","status":"canceled","error_code":30006,"date_updated":"Mon, 07 Dec 2026 10:00:00 GMT"}`)
		case "/2010-04-01/Accounts/go-fixture-account/Messages/go-carrier-rejected.json":
			_, _ = io.WriteString(w, `{"sid":"go-carrier-rejected","status":"undelivered","error_code":30003,"error_message":"Carrier refused delivery for go-fixture-auth"}`)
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
	withOffset, err := sms.GetStatus(t.Context(), registry, "go-twilio-date")
	if err != nil || withOffset.Status != sms.Delivered || withOffset.DeliveredAt.Format(time.RFC3339) != "2026-12-07T10:00:00Z" {
		t.Fatal("the REST delivery timestamp did not preserve its numeric offset")
	}
	canceled, err := sms.GetStatus(t.Context(), registry, "go-canceled")
	if err != nil || canceled.Status != sms.Failed || !canceled.DeliveredAt.IsZero() || canceled.Error != "Twilio error 30006" {
		t.Fatal("canceled Twilio message did not report terminal failure cleanly")
	}
	rejected, err := sms.GetStatus(t.Context(), registry, "go-carrier-rejected")
	if err != nil || rejected.Status != sms.Failed || rejected.Error != "Carrier refused delivery for [redacted]" {
		t.Fatal("the Twilio delivery status did not preserve the redacted carrier message")
	}
	if _, err := sms.GetStatus(t.Context(), registry, "../go-other"); !errors.Is(err, sms.ErrInvalid) {
		t.Fatal("unsafe message identifier reached the transport")
	}
}

func TestTwilioScopesCredentialsAndBlocksRedirects(t *testing.T) {
	const account, credential = "go-twilio-account", "go-twilio-fixture-credential"
	var posted, followed atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		followed.Add(1)
		w.WriteHeader(http.StatusAccepted)
	}))
	defer other.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, password, valid := r.BasicAuth()
		if !valid || user != account || password != credential || r.Method != http.MethodPost {
			t.Error("the Twilio endpoint lost its explicit authentication")
		}
		posted.Add(1)
		http.Redirect(w, r, other.URL, http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	t.Setenv(accountName, "go-ambient-account")
	t.Setenv(tokenName, "go-ambient-token")
	t.Setenv(senderName, "+15005550001")
	cfg := Config{BaseURL: server.URL}
	var missing *secrets.ConfigError
	for _, key := range []string{accountName, tokenName} {
		p, err := New(cfg)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := p.GetStatus(t.Context(), "go-message"); !errors.As(err, &missing) || missing.ErrorKey() != "config.notConfigured" ||
			!strings.Contains(missing.Error(), key) || posted.Load() != 0 {
			t.Fatal("the endpoint inherited ambient credentials or lost the setup diagnostic")
		}
		cfg.AccountSID = account
	}
	cfg.AuthToken = credential
	provider, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(cfg)
	if err != nil || strings.Contains(string(data), credential) || strings.Contains(fmt.Sprintf("%#v %#v", cfg, provider), credential) {
		t.Fatal("Twilio configuration diagnostics exposed its authentication token")
	}
	if _, err := provider.Send(t.Context(), "+15005550006", "go-message", sms.Options{}); !errors.Is(err, sms.ErrSenderRequired) || posted.Load() != 0 {
		t.Fatal("a custom endpoint inherited the ambient sender")
	}
	if _, err := provider.Send(t.Context(), "+15005550006", "go-message", sms.Options{From: "+15005550001"}); err == nil ||
		strings.Contains(err.Error(), credential) || posted.Load() != 1 || followed.Load() != 0 {
		t.Fatal("the call followed an authenticated redirect or exposed its credential")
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

func TestTwilioConfiguredSenderLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_SMS_VENDOR") != "1" {
		t.Skip("enable the read-only Twilio probe")
	}
	account, credential, sender := os.Getenv(accountName), os.Getenv(tokenName), os.Getenv(senderName)
	if !sid.MatchString(account) || credential == "" || sender == "" {
		t.Skip("Twilio account and sender bindings are required")
	}
	if sms.Validate(sender, "go-fixture", sms.Options{}) != nil {
		t.Fatal("the configured Twilio sender is not an E.164 number")
	}
	p, err := New(Config{AccountSID: account, AuthToken: credential, DefaultFrom: sender})
	if err != nil {
		t.Fatal("could not initialize Twilio")
	}
	params := url.Values{"PhoneNumber": {sender}, "PageSize": {"1"}}
	response, err := p.transport.Do(t.Context(), httpclient.Request{
		Method: http.MethodGet,
		URL:    "/2010-04-01/Accounts/" + account + "/IncomingPhoneNumbers.json?" + params.Encode(),
		Header: http.Header{"Accept": {"application/json"}, "Authorization": {
			"Basic " + base64.StdEncoding.EncodeToString([]byte(account+":"+credential)),
		}},
	})
	if err != nil {
		var rejected *vendorwire.Failure
		if errors.As(err, &rejected) {
			t.Fatalf("Twilio sender lookup returned HTTP %d", rejected.Status)
		}
		t.Fatal("Twilio sender lookup failed")
	}
	var result struct {
		Numbers []struct {
			PhoneNumber  string `json:"phone_number"`
			Capabilities struct {
				SMS bool `json:"sms"`
			} `json:"capabilities"`
		} `json:"incoming_phone_numbers"`
	}
	if json.Unmarshal(response.Body, &result) != nil || len(result.Numbers) != 1 ||
		result.Numbers[0].PhoneNumber != sender || !result.Numbers[0].Capabilities.SMS {
		t.Fatal("Twilio did not return the configured sender as an SMS-capable account number")
	}
}

func TestTwilioParityLazyCredentialsStatusAndBulk(t *testing.T) {
	// Verify SecretDefinitions match the canonical Twilio secret keys.
	defs := SecretDefinitions()
	if len(defs) != 3 || defs[0].Key != "TWILIO_ACCOUNT_SID" || defs[1].Key != "TWILIO_AUTH_TOKEN" || defs[2].Key != "TWILIO_FROM_NUMBER" {
		t.Fatalf("unexpected Twilio SecretDefinitions: %+v", defs)
	}
	for _, d := range defs {
		if d.Required == nil || !*d.Required || d.HelpURL == "" || d.Description == "" {
			t.Fatalf("Twilio secret definition %q missing required metadata: %+v", d.Key, d)
		}
	}

	var calls atomic.Int32
	var lastFrom atomic.Value
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		switch {
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/Messages.json"):
			_ = r.ParseForm()
			lastFrom.Store(r.Form.Get("From"))
			status := r.Form.Get("Body")
			if !strings.HasPrefix(status, "status:") {
				status = "queued"
			} else {
				status = strings.TrimPrefix(status, "status:")
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"sid":    "SM-" + status,
				"status": status,
				"to":     r.Form.Get("To"),
			})
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/Messages/SM-bad-date.json"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"sid":          "SM-bad-date",
				"status":       "delivered",
				"date_updated": "not-a-timestamp",
			})
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/Messages/SM-sent-date.json"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"sid":          "SM-sent-date",
				"status":       "sent",
				"date_updated": "Mon, 07 Dec 2026 10:00:00 GMT",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	// Lazy credential validation: New succeeds with missing credentials; Send fails
	// with TWILIO_ACCOUNT_SID -> TWILIO_AUTH_TOKEN -> TWILIO_FROM_NUMBER in order.
	noCreds, err := New(Config{BaseURL: server.URL})
	if err != nil {
		t.Fatalf("New must not eagerly reject missing credentials: %v", err)
	}
	var cfgErr *secrets.ConfigError
	if _, err := noCreds.Send(t.Context(), "+15005550006", "hello", sms.Options{}); !errors.As(err, &cfgErr) || !strings.Contains(cfgErr.Error(), "TWILIO_ACCOUNT_SID") {
		t.Fatalf("expected TWILIO_ACCOUNT_SID error before sender check, got %v", err)
	}
	noToken, err := New(Config{BaseURL: server.URL, AccountSID: "go-fixture-account"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := noToken.Send(t.Context(), "+15005550006", "hello", sms.Options{}); !errors.As(err, &cfgErr) || !strings.Contains(cfgErr.Error(), "TWILIO_AUTH_TOKEN") {
		t.Fatalf("expected TWILIO_AUTH_TOKEN error before sender check, got %v", err)
	}

	p, err := New(Config{
		BaseURL:     server.URL,
		AccountSID:  "go-fixture-account",
		AuthToken:   "go-fixture-auth",
		DefaultFrom: "+15005550001",
	})
	if err != nil {
		t.Fatal(err)
	}

	// ScheduledAt without MessagingServiceSID must wrap sms.ErrScheduling without hitting network.
	if _, err := p.Send(t.Context(), "+15005550006", "scheduled", sms.Options{
		ScheduledAt: time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC),
	}); !errors.Is(err, sms.ErrScheduling) || calls.Load() != 0 {
		t.Fatalf("expected sms.ErrScheduling with zero calls, got err=%v calls=%d", err, calls.Load())
	}

	// Verify complete Twilio status mapping parity and Options.From override.
	statusCases := []struct {
		raw  string
		want sms.Status
	}{
		{"queued", sms.Queued},
		{"accepted", sms.Queued},
		{"scheduled", sms.Queued},
		{"sending", sms.Sent},
		{"sent", sms.Sent},
		{"delivered", sms.Delivered},
		{"read", sms.Delivered},
		{"failed", sms.Failed},
		{"undelivered", sms.Failed},
		{"canceled", sms.Failed},
		{"unknown-future-state", sms.Queued},
	}
	for _, tc := range statusCases {
		res, sendErr := p.Send(t.Context(), "+15005550006", "status:"+tc.raw, sms.Options{From: "+15005559999"})
		if sendErr != nil || res.Status != tc.want || res.ID != "SM-"+tc.raw || lastFrom.Load() != "+15005559999" {
			t.Fatalf("Send(status=%q) got (%+v, %v, from=%v), want status=%q", tc.raw, res, sendErr, lastFrom.Load(), tc.want)
		}
	}

	// SendBulk: empty input returns empty non-nil results; returned failed status counts as failed.
	empty := p.SendBulk(t.Context(), nil)
	if empty.Total != 0 || empty.Successful != 0 || empty.Failed != 0 || empty.Results == nil || len(empty.Results) != 0 {
		t.Fatalf("unexpected empty SendBulk result: %+v", empty)
	}
	bulk := p.SendBulk(t.Context(), []sms.Message{
		{To: "+15005550006", Message: "status:queued", Options: sms.Options{From: "+15005558888"}},
		{To: "+15005550007", Message: "status:undelivered"},
	})
	if bulk.Total != 2 || bulk.Successful != 1 || bulk.Failed != 1 ||
		bulk.Results[0].Status != sms.Queued || bulk.Results[1].Status != sms.Failed || bulk.Results[1].ID != "SM-undelivered" {
		t.Fatalf("unexpected SendBulk result: %+v", bulk)
	}

	// GetStatus: non-delivered omits DeliveredAt even with date_updated; unparseable date leaves zero time.
	sentStatus, err := p.GetStatus(t.Context(), "SM-sent-date")
	if err != nil || sentStatus.Status != sms.Sent || sentStatus.DeliveredAt != (time.Time{}) {
		t.Fatalf("non-delivered status should not set DeliveredAt: %+v, err=%v", sentStatus, err)
	}
	badDateStatus, err := p.GetStatus(t.Context(), "SM-bad-date")
	if err != nil || badDateStatus.Status != sms.Delivered || badDateStatus.DeliveredAt != (time.Time{}) {
		t.Fatalf("unparseable date_updated should leave zero DeliveredAt: %+v, err=%v", badDateStatus, err)
	}
}
