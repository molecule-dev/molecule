package agentmail

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/emailsinbound"
)

const (
	inboxID = "go-inbox@example.test"
	emailID = "<go-message+first@example.test>"
)

func TestAgentMailCredentialsAreScopedToVendorEndpoints(t *testing.T) {
	const synthetic = "go-dedicated-agentmail-fixture"
	t.Setenv("AGENTMAIL_API_KEY", synthetic)
	t.Setenv("AGENTMAIL_WEBHOOK_SECRET", "whsec_"+base64.RawStdEncoding.EncodeToString([]byte(synthetic)))
	t.Setenv("AGENTMAIL_INBOX_ID", inboxID)
	t.Setenv("AGENTMAIL_BASE_URL", RegionalBaseURL+"/")
	var first, redirected atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirected.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer target.Close()
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		first.Add(1)
		http.Redirect(w, r, target.URL, http.StatusTemporaryRedirect)
	}))
	defer redirect.Close()
	managed, err := New(Config{})
	if err != nil || managed.apiKey != synthetic || !managed.hasSecret || managed.inboxID != inboxID {
		t.Fatal("regional AgentMail did not use its own environment configuration")
	}
	other, err := New(Config{BaseURL: redirect.URL, InboxID: inboxID})
	if err != nil || other.apiKey != "" || other.hasSecret {
		t.Fatal("an alternate endpoint inherited the AgentMail vendor secrets")
	}
	message := emailsinbound.Message{ID: emailID}
	reply := emailsinbound.Reply{TextBody: "go-scoped-reply"}
	if _, err := other.ReplyTo(t.Context(), message, reply); err == nil || first.Load() != 0 {
		t.Fatal("an endpoint without an explicitly configured key received a request")
	}
	config := Config{BaseURL: redirect.URL, InboxID: inboxID, APIKey: synthetic, SigningKey: synthetic}
	explicit, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	_, err = explicit.ReplyTo(t.Context(), message, reply)
	var failed *APIError
	if !errors.As(err, &failed) || failed.Status != http.StatusTemporaryRedirect || first.Load() != 1 || redirected.Load() != 0 {
		t.Fatal("the explicit API transport did not keep the reply at its configured origin")
	}
	raw, err := json.Marshal(config)
	if err != nil || strings.Contains(string(raw), synthetic) ||
		strings.Contains(fmt.Sprintf("%v %#v %v %#v", config, config, explicit, explicit), synthetic) {
		t.Fatal("AgentMail configuration diagnostics exposed secrets")
	}
	definitions := SecretDefinitions()
	if len(definitions) != 5 || definitions[0].Key != "AGENTMAIL_API_KEY" || definitions[1].Key != "AGENTMAIL_WEBHOOK_SECRET" {
		t.Fatal("AgentMail ingress and API credential definitions are incomplete")
	}
}

func TestAgentMailSignedWebhookContract(t *testing.T) {
	ctx := t.Context()
	t.Setenv("AGENTMAIL_WEBHOOK_SECRET", "")
	key := []byte("go-svix-synthetic-key")
	at := time.Unix(1700000000, 0)
	clock := func() time.Time { return at }
	provider, err := New(Config{SigningKey: "whsec_" + base64.StdEncoding.EncodeToString(key), Now: clock})
	if err != nil {
		t.Fatal(err)
	}
	body := []byte(`{"event_type":"message.received","message":{"inbox_id":"go-inbox@example.test","message_id":"<go-message+first@example.test>","text":""}}`)
	header := func(prefix string, ts int64, source []byte) http.Header {
		mac := hmac.New(sha256.New, key)
		_, _ = fmt.Fprintf(mac, "go-event.%d.", ts)
		_, _ = mac.Write(source)
		return http.Header{
			prefix + "-id":        {"go-event"},
			prefix + "-timestamp": {fmt.Sprint(ts)},
			prefix + "-signature": {"v2,ignored v1,incorrect", "v1," + base64.RawStdEncoding.EncodeToString(mac.Sum(nil))},
		}
	}
	for _, prefix := range []string{"svix", "webhook"} {
		if valid, err := provider.VerifySignature(ctx, header(prefix, at.Unix(), body), body); err != nil || !valid {
			t.Fatalf("valid %s signature rejected: %v", prefix, err)
		}
	}
	if valid, err := provider.VerifySignature(ctx, header("svix", at.Unix()-301, body), body); err != nil || valid {
		t.Fatalf("stale signature accepted: %v", err)
	}
	if valid, err := provider.VerifySignature(ctx, header("svix", at.Unix(), body), append(body, ' ')); err != nil || valid {
		t.Fatalf("modified raw bytes accepted: %v", err)
	}
	unconfigured, err := New(Config{Now: clock})
	if err != nil {
		t.Fatal(err)
	}
	if valid, err := unconfigured.VerifySignature(ctx, nil, body); err == nil || valid {
		t.Fatal("missing signing secret treated as an ordinary rejection")
	}
	parsed, err := provider.ParseWebhookPayload(ctx, nil, body)
	if err != nil || parsed.TextBody == nil || *parsed.TextBody != "" || parsed.ReceivedAt != at.UTC() || parsed.ID != emailID {
		t.Fatalf("parsing a webhook with an empty body: %+v %v", parsed, err)
	}
	other, err := New(Config{InboxID: "go-other@example.test"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := other.ParseWebhookPayload(ctx, nil, body); !errors.Is(err, emailsinbound.ErrPayload) {
		t.Fatalf("wrong inbox accepted: %v", err)
	}
}

func TestAgentMailHydratesAndReplies(t *testing.T) {
	var hydrated, attachment, download, reply atomic.Int32
	const encodedMessage = "/v0/inboxes/go-inbox%40example.test/messages/%3Cgo-message%2Bfirst%40example.test%3E"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/go-fixture-content" && r.Header.Get("Authorization") != "Bearer go-agentmail-fixture" {
			t.Error("missing AgentMail API authorization")
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.EscapedPath() {
		case "GET " + encodedMessage:
			hydrated.Add(1)
			_, _ = w.Write([]byte(`{"inbox_id":"go-different","message_id":"go-different","from_":[" go-sender@example.test ",17],"to":"go-recipient@example.test","cc":["go-cc@example.test"],"subject":"go-message","text":"go-plain","html":"<p>go-html</p>","timestamp":"2023-11-14T22:13:20Z","headers":{"X-Go-Trace":["go-first",17,"go-second"]},"in_reply_to":"<go-parent@example.test>","references":["<go-first@example.test>","  "],"attachments":[null,{"attachment_id":"go-image+one","filename":"go-image.png","content_type":"image/png","size":4,"content_id":"go-image"}]}`))
		case "GET " + encodedMessage + "/attachments/go-image%2Bone":
			attachment.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]string{"download_url": "http://" + r.Host + "/go-fixture-content?key=go-file%20name&value=go-plus%2B"})
		case "GET /go-fixture-content":
			download.Add(1)
			if r.Header.Get("Authorization") != "" || r.URL.RawQuery != "key=go-file%20name&value=go-plus%2B" {
				t.Error("presigned download changed the signed query or attached authorization")
			}
			_, _ = w.Write([]byte{0, 1, 10, 255})
		case "POST " + encodedMessage + "/reply":
			reply.Add(1)
			var request struct {
				To          string
				Text        string
				Headers     map[string]string
				Attachments []struct {
					Name        string `json:"filename"`
					Disposition string `json:"content_disposition"`
					ID          string `json:"content_id"`
				}
			}
			if json.NewDecoder(r.Body).Decode(&request) != nil || request.To != "go-sender@example.test" ||
				request.Text != "go-reply" || request.Headers["X-Go-Client"] != "go-app" ||
				len(request.Attachments) != 1 || request.Attachments[0].Name != "go-image.png" ||
				request.Attachments[0].ID != "go-image" || request.Attachments[0].Disposition != "inline" {
				t.Errorf("incorrect AgentMail reply fields: %+v", request)
			}
			_, _ = w.Write([]byte(`{"message_id":"<go-reply@example.test>"}`))
		default:
			t.Error("unexpected AgentMail fixture operation")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	t.Setenv("AGENTMAIL_INBOX_ID", "")
	p, err := New(Config{BaseURL: server.URL + "/", APIKey: "go-agentmail-fixture"})
	if err != nil {
		t.Fatal(err)
	}
	body := []byte(`{"event_type":"message.received.unauthenticated","message":{"inbox_id":"go-inbox@example.test","message_id":"<go-message+first@example.test>"}}`)
	current, err := p.ParseWebhookPayload(t.Context(), nil, body)
	if err != nil || current.ID != emailID || current.MessageID != "go-message+first@example.test" ||
		current.From != "go-sender@example.test" || !reflect.DeepEqual(current.To, []string{"go-recipient@example.test"}) ||
		current.Subject != "go-message" || current.TextBody == nil || *current.TextBody != "go-plain" ||
		current.ReceivedAt.Unix() != 1700000000 || current.InReplyTo != "go-parent@example.test" ||
		!reflect.DeepEqual(current.References, []string{"go-first@example.test"}) ||
		!reflect.DeepEqual(current.Headers["x-go-trace"], emailsinbound.HeaderValues{"go-first", "go-second"}) ||
		len(current.Attachments) != 1 || current.Attachments[0].ContentBase64 != "AAEK/w==" ||
		current.Attachments[0].SizeBytes == nil || *current.Attachments[0].SizeBytes != 4 {
		t.Fatalf("hydrated message: %+v %v", current, err)
	}
	sent, err := p.ReplyTo(t.Context(), current, emailsinbound.Reply{
		TextBody: "go-reply", Attachments: current.Attachments, Headers: map[string]string{"X-Go-Client": "go-app"},
	})
	if err != nil || sent.ID != "<go-reply@example.test>" || !p.SupportsReply() ||
		hydrated.Load() != 1 || attachment.Load() != 1 || download.Load() != 1 || reply.Load() != 1 {
		t.Fatalf("memoized threaded reply: %+v %v", sent, err)
	}
}

func TestAgentMailScopedErrors(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "30")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":"go-private-fixture"}`))
	}))
	defer server.Close()
	p, err := New(Config{BaseURL: server.URL, APIKey: "go-fixture", InboxID: inboxID})
	if err != nil {
		t.Fatal(err)
	}
	_, err = p.ReplyTo(t.Context(), emailsinbound.Message{ID: emailID}, emailsinbound.Reply{TextBody: "go-reply"})
	var failed *APIError
	if !errors.As(err, &failed) || failed.Status != http.StatusTooManyRequests ||
		failed.RetryAfter == nil || *failed.RetryAfter != 30*time.Second || strings.Contains(err.Error(), "go-private-fixture") {
		t.Fatalf("safe Retry-After handling: %v", err)
	}
	if _, err := p.ReplyTo(t.Context(), emailsinbound.Message{ID: ".."}, emailsinbound.Reply{}); !errors.Is(err, emailsinbound.ErrReply) {
		t.Fatalf("invalid path component reached AgentMail: %v", err)
	}
	if _, err := New(Config{BaseURL: "http://go-public.example.test"}); err == nil {
		t.Fatal("accepted a public plain HTTP API endpoint")
	}
}
