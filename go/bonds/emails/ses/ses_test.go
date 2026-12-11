package ses

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/sesv2"
	"github.com/aws/aws-sdk-go-v2/service/sesv2/types"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/emailwire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func TestSESResolvesProxyAgainstItsEndpoint(t *testing.T) {
	for _, key := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "AWS_SES_ENDPOINT"} {
		t.Setenv(key, "")
	}
	var connects atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect || r.Host != "go-ses.example.invalid:443" || r.Header.Get("Authorization") != "" {
			t.Error("the HTTPS tunnel used the wrong authority or exposed AWS authorization")
		}
		connects.Add(1)
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer proxy.Close()
	address := "https://go-ses.example.invalid"
	config := Config{Endpoint: address, Credentials: credentials.NewStaticCredentialsProvider("go-proxy-fixture", "go-local-only", "")}
	selected := func() (*Provider, bool) {
		t.Helper()
		provider, err := Open(t.Context(), config)
		if err != nil {
			t.Fatal("could not construct the SES proxy fixture")
		}
		client := provider.client.Options().HTTPClient.(*http.Client)
		transport := client.Transport.(*http.Transport)
		request, err := http.NewRequestWithContext(t.Context(), http.MethodPost, address, nil)
		if err != nil {
			t.Fatal("could not prepare the SES endpoint fixture")
		}
		upstream, err := transport.Proxy(request)
		if err != nil {
			t.Fatal("could not resolve the SES proxy")
		}
		return provider, upstream != nil
	}
	if _, usesProxy := selected(); usesProxy {
		t.Fatal("an unconfigured environment selected a proxy")
	}
	t.Setenv("HTTPS_PROXY", proxy.URL)
	provider, usesProxy := selected()
	if !usesProxy {
		t.Fatal("the configured HTTPS proxy was ignored")
	}
	mailbox := mail.Address{Address: "go-proxy-fixture@example.test"}
	if _, err := provider.SendMail(t.Context(), emails.Message{From: mailbox, To: []mail.Address{mailbox}, Subject: "go-proxy", Text: "go-test"}); err == nil || connects.Load() != 1 {
		t.Fatal("the signed SES request did not use exactly one isolated HTTPS tunnel")
	}
	t.Setenv("NO_PROXY", "go-ses.example.invalid")
	if _, usesProxy := selected(); usesProxy {
		t.Fatal("the configured SES endpoint did not honor NO_PROXY")
	}
}

type sesDiagnostics struct{ events chan analytics.Event }

func (d sesDiagnostics) Track(_ context.Context, event analytics.Event) error {
	d.events <- event
	return nil
}
func (sesDiagnostics) Identify(context.Context, analytics.User) error { return nil }
func (sesDiagnostics) Page(context.Context, analytics.PageView) error { return nil }

func TestSESReportsSanitizedDeliveryDiagnostics(t *testing.T) {
	for _, scenario := range []struct {
		name   string
		status int
		error  string
	}{{"vendor-rejected", http.StatusForbidden, "SesHttp403"}, {"missing-message-id", http.StatusOK, "SesError"}} {
		t.Run(scenario.name, func(t *testing.T) {
			registry := &bond.Registry{}
			events := make(chan analytics.Event, 2)
			if err := analytics.SetProvider(registry, sesDiagnostics{events: events}); err != nil {
				t.Fatal("could not configure the scoped analytics fixture")
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(scenario.status)
				_, _ = io.WriteString(w, `{"message":"go-private-upstream-detail"}`)
			}))
			defer server.Close()
			provider, err := Open(t.Context(), Config{Endpoint: server.URL, Registry: registry,
				Credentials: credentials.NewStaticCredentialsProvider("go-diagnostic-fixture", "go-private-fixture", "")})
			if err != nil {
				t.Fatal("could not configure SES diagnostics")
			}
			mailbox := mail.Address{Address: "go-private-fixture@example.test"}
			_, err = provider.SendMail(t.Context(), emails.Message{From: mailbox, To: []mail.Address{mailbox}, Subject: "go-private-subject", Text: "go-private-message"})
			if err == nil || strings.Contains(err.Error(), "go-private-") {
				t.Fatal("the delivery failure was missing or contained a private value")
			}
			select {
			case event := <-events:
				want := analytics.Properties{"bond": "emails-ses", "operation": "send", "errorName": scenario.error}
				if event.Name != "bond.failure" || !reflect.DeepEqual(event.Properties, want) {
					t.Fatal("the diagnostics did not contain only the public SES failure classification")
				}
			case <-time.After(3 * time.Second):
				t.Fatal("the SES provider did not report its scoped failure event")
			}
		})
	}
}

func TestSESUsesSignedRawMIMEAndPreservesEnvelope(t *testing.T) {
	requests := make(chan struct {
		Destination      types.Destination
		FromEmailAddress string
		Content          struct{ Raw types.RawMessage }
	}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v2/email/outbound-emails" ||
			!strings.Contains(r.Header.Get("Authorization"), "/us-west-2/ses/aws4_request") {
			t.Error("expected the SES API route and SigV4 authorization")
		}
		var payload struct {
			Destination      types.Destination
			FromEmailAddress string
			Content          struct{ Raw types.RawMessage }
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Error("invalid SES API payload")
		}
		requests <- payload
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"MessageId":"go-fixture"}`)
	}))
	defer server.Close()
	t.Setenv("AWS_SES_REGION", "us-west-2")
	t.Setenv("AWS_SES_ENDPOINT", server.URL)
	provider, err := Open(t.Context(), Config{Credentials: credentials.NewStaticCredentialsProvider("fixture", "local-only", "")})
	if err != nil {
		t.Fatal(err)
	}
	from := mail.Address{Name: "Molecule", Address: "go-source@example.test"}
	replyTo := mail.Address{Address: "go-reply@example.test"}
	primary := mail.Address{Address: "go-primary@example.test"}
	copy := mail.Address{Address: "go-copy@example.test"}
	blind := mail.Address{Address: "go-blind@example.test"}
	wantRecipients := []string{primary.Address, copy.Address, blind.Address}
	result, err := provider.SendMail(t.Context(), emails.Message{From: from, To: []mail.Address{primary},
		CC: []mail.Address{primary, copy}, BCC: []mail.Address{blind}, ReplyTo: &replyTo, Subject: "go-SES café",
		Text: "Hello plain", HTML: "<p>Hello HTML</p>", Headers: map[string]string{"References": "<go-first@example.test>"},
		Attachments: []emails.Attachment{{Filename: "test.txt", Content: []byte("test fixture"), MIMEType: "text/plain"}}})
	if err != nil || !reflect.DeepEqual(result.Accepted, wantRecipients) || result.Rejected == nil || len(result.Rejected) > 0 ||
		result.MessageID != "<go-fixture@us-west-2.amazonses.com>" || result.Response != "go-fixture" {
		t.Fatalf("unexpected send result: %#v %v", result, err)
	}
	payload := <-requests
	if payload.FromEmailAddress != from.String() || !reflect.DeepEqual(payload.Destination.ToAddresses, wantRecipients) {
		t.Fatal("SES envelope lost mailboxes")
	}
	message, err := mail.ReadMessage(strings.NewReader(string(payload.Content.Raw.Data)))
	if err != nil {
		t.Fatal("could not read raw MIME")
	}
	if message.Header.Get("Bcc") != "" || strings.Contains(string(payload.Content.Raw.Data), blind.Address) ||
		message.Header.Get("Reply-To") != replyTo.String() || message.Header.Get("From") != from.String() ||
		message.Header.Get("References") != "<go-first@example.test>" {
		t.Fatal("unexpected MIME address headers")
	}
	subject, _ := new(mime.WordDecoder).DecodeHeader(message.Header.Get("Subject"))
	if subject != "go-SES café" {
		t.Fatal("MIME subject was not round-tripped")
	}
	media, parameters, _ := mime.ParseMediaType(message.Header.Get("Content-Type"))
	if media != "multipart/mixed" || parameters["boundary"] == "" {
		t.Fatal("expected MIME attachment container")
	}
	parts := multipart.NewReader(message.Body, parameters["boundary"])
	body, err := parts.NextPart()
	if err != nil || !strings.HasPrefix(body.Header.Get("Content-Type"), "multipart/alternative") {
		t.Fatal("expected MIME text and HTML alternatives")
	}
	content, _ := io.ReadAll(body)
	if !strings.Contains(string(content), "Hello plain") || !strings.Contains(string(content), "Hello HTML") {
		t.Fatal("raw MIME alternatives were lost")
	}
	attachment, err := parts.NextPart()
	if err != nil || attachment.Header.Get("Content-Id") != "" || attachment.FileName() != "test.txt" {
		t.Fatal("regular attachment did not round-trip")
	}
	data, _ := io.ReadAll(attachment)
	if string(data) != "dGVzdCBmaXh0dXJl\r\n" {
		t.Fatal("attachment encoding changed")
	}
}

func TestSESRejectsInvalidMessagesAndDoesNotRetryDelivery(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		fmt.Fprint(w, `{"message":"private upstream details"}`)
	}))
	defer server.Close()
	provider, err := Open(t.Context(), Config{Endpoint: server.URL,
		Credentials: credentials.NewStaticCredentialsProvider("fixture", "local-only", "")})
	if err != nil {
		t.Fatal(err)
	}
	addr := mail.Address{Address: "go-fixture@example.test"}
	msg := emails.Message{From: addr, To: []mail.Address{addr}, Subject: "invalid\r\nBcc: extra", Text: "text"}
	if _, err = provider.SendMail(t.Context(), msg); err == nil || requests.Load() != 0 {
		t.Fatal("invalid message reached the network")
	}
	msg.Subject = "go-delivery"
	for i := 0; i < 50; i++ {
		msg.To = append(msg.To, mail.Address{Address: fmt.Sprintf("go-fixture-%d@example.test", i)})
	}
	if _, err = provider.SendMail(t.Context(), msg); err == nil || requests.Load() != 0 {
		t.Fatal("SES recipient limit was not enforced")
	}
	msg.To = []mail.Address{addr}
	_, err = provider.SendMail(t.Context(), msg)
	var failure *vendorwire.Failure
	if !errors.As(err, &failure) || failure.Status != http.StatusServiceUnavailable ||
		strings.Contains(err.Error(), "private") || requests.Load() != 1 {
		t.Fatal("SES failure leaked upstream details or retried delivery")
	}
}

func TestSESRejectsUnscopedEndpointAndRedactsConfiguration(t *testing.T) {
	t.Setenv("AWS_SES_ENDPOINT", "https://go-configured-ses.example.test")
	const explicitEndpoint = "https://go-explicit-ses.example.test"
	if provider, err := Open(t.Context(), Config{Endpoint: explicitEndpoint}); provider != nil || err == nil || !strings.Contains(err.Error(), "scoped credentials") {
		t.Fatal("an alternate SES endpoint could use the ambient AWS credential chain")
	}
	options := Config{Endpoint: explicitEndpoint, Credentials: credentials.NewStaticCredentialsProvider("go-fixture-identity", "go-fixture-secret", "")}
	provider, err := Open(t.Context(), options)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(options)
	if err != nil || strings.Contains(string(encoded), explicitEndpoint) || strings.Contains(fmt.Sprintf("%v %#v %#v", options, options, provider), "go-fixture-secret") {
		t.Fatal("SES diagnostics exposed an endpoint or credential")
	}
}

func TestSESMissingCredentialsFailBeforeDelivery(t *testing.T) {
	var deliveries atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { deliveries.Add(1) }))
	defer server.Close()
	provider, err := Open(t.Context(), Config{Endpoint: server.URL, Credentials: aws.CredentialsProviderFunc(func(context.Context) (aws.Credentials, error) {
		return aws.Credentials{}, errors.New("go-private-chain-diagnostic")
	})})
	if err != nil {
		t.Fatal(err)
	}
	addr := mail.Address{Address: "go-fixture@example.test"}
	message := emails.Message{From: addr, To: []mail.Address{addr}, Subject: "go-unconfigured", Text: "Go fixture"}
	_, err = provider.SendMail(t.Context(), message)
	var unavailable *secrets.ConfigError
	if !errors.As(err, &unavailable) || unavailable.StatusCode() != http.StatusServiceUnavailable ||
		unavailable.ErrorKey() != "config.notConfigured" || !strings.Contains(err.Error(), "AWS_ACCESS_KEY_ID") ||
		strings.Contains(err.Error(), "go-private-chain-diagnostic") || deliveries.Load() != 0 {
		t.Fatal("missing SES credentials did not produce a safe setup error before delivery")
	}
}

func liveProvider(t *testing.T) (*Provider, context.Context) {
	t.Helper()
	if os.Getenv("MOLECULE_TEST_SES_VENDOR") != "1" {
		t.Skip("requires an explicitly enabled AWS SES sandbox")
	}
	t.Setenv("AWS_SES_ENDPOINT", "")
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	t.Cleanup(cancel)
	provider, err := Open(ctx, Config{})
	if err != nil {
		t.Fatal(err)
	}
	return provider, ctx
}

func TestSESCredentialLive(t *testing.T) {
	provider, ctx := liveProvider(t)
	if _, err := provider.client.GetAccount(ctx, &sesv2.GetAccountInput{}); err != nil {
		t.Fatal(requestFailure(ctx, "account probe", err))
	}
}

func TestSESMailboxSimulatorLive(t *testing.T) {
	provider, ctx := liveProvider(t)
	from := mail.Address{Address: os.Getenv("MOLECULE_TEST_SES_FROM")}
	if from.Address == "" {
		pages := sesv2.NewListEmailIdentitiesPaginator(provider.client, &sesv2.ListEmailIdentitiesInput{})
		for pages.HasMorePages() && from.Address == "" {
			page, err := pages.NextPage(ctx)
			if err != nil {
				t.Fatal(requestFailure(ctx, "identity probe", err))
			}
			for _, identity := range page.EmailIdentities {
				if identity.SendingEnabled && identity.VerificationStatus == types.VerificationStatusSuccess {
					switch identity.IdentityType {
					case types.IdentityTypeDomain:
						from.Address = "go-codex-ses@" + aws.ToString(identity.IdentityName)
					case types.IdentityTypeEmailAddress:
						from.Address = aws.ToString(identity.IdentityName)
					}
					if from.Address != "" {
						break
					}
				}
			}
		}
	}
	if !emailwire.ValidAddress(from) {
		t.Skip("no verified sender is configured for the AWS mailbox simulator")
	}
	recipient := mail.Address{Address: "success@simulator.amazonses.com"}
	for _, test := range []struct {
		name        string
		text        string
		attachments []emails.Attachment
	}{
		{name: "plain-body", text: "Synthetic Molecule delivery to the AWS mailbox simulator."},
		{name: "attachment-only", attachments: []emails.Attachment{{Filename: "go-ses-simulator.txt", MIMEType: "text/plain", Content: []byte("Go fixture")}}},
	} {
		t.Run(test.name, func(t *testing.T) {
			result, err := provider.SendMail(ctx, emails.Message{From: from, To: []mail.Address{recipient},
				Subject: "go-Sandbox SES " + test.name, Text: test.text, Attachments: test.attachments})
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(result.Accepted, []string{recipient.Address}) || len(result.Rejected) != 0 || result.MessageID == "" {
				t.Fatal("SES mailbox simulator did not confirm delivery acceptance")
			}
		})
	}
}
