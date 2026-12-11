package emailtemplates_test

import (
	"context"
	"crypto/rand"
	"errors"
	"net/http"
	"net/mail"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/bonds/i18n/simple"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/emailtemplates"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/utilities/smtp"
)

func TestTemplateRegistryRenderAndSend(t *testing.T) {
	registry := new(bond.Registry)
	translator := simple.New("en")
	translator.Add("fr", map[string]string{
		"go.fixture.subject":                   "Bonjour {{name}}",
		"go.fixture.html":                      `<p>{{name}}</p><a title="go > elsewhere" href="{{url}}">{{label}}</a><span data-value={{data}}>{{missing}}</span>`,
		"emailTemplates.error.unknownTemplate": "Modèle inconnu {{key}}.",
	})
	if err := bond.Register[i18n.Provider](registry, i18n.Category, translator); err != nil {
		t.Fatal(err)
	}
	service, err := emailtemplates.New(registry)
	if err != nil {
		t.Fatal(err)
	}
	builtins := service.List()
	if len(builtins) != 6 || builtins[0].Key != "subscription.started" || builtins[5].Key != "subscription.trialEnding" {
		t.Fatal("built-in templates lost their stable keys or declaration order")
	}
	template := emailtemplates.Template{Key: builtins[0].Key, SubjectKey: "go.fixture.subject", TextKey: "go.fixture.text", HTMLKey: "go.fixture.html",
		DefaultSubject: "Hello {{name}}", DefaultText: "{{name}} {{data}} {{when}} {{missing}}", DefaultHTML: "<p>{{name}}</p>", Variables: []string{"name"}}
	if err := service.Register(template, emailtemplates.Template{Key: "go-extra", SubjectKey: "go.extra.subject", TextKey: "go.extra.text"}); err != nil {
		t.Fatal(err)
	}
	if err := service.Register(emailtemplates.Template{Key: "go-invalid", TextKey: "go.extra.text"}); !errors.Is(err, emailtemplates.ErrInvalidTemplate) {
		t.Fatal("malformed template did not fail before changing the registry")
	}
	template.Variables[0] = "go-mutated"
	registered, found := service.Get(template.Key)
	if !found || registered.Variables[0] != "name" || service.List()[1].Key != "go-extra" {
		t.Fatal("registry did not snapshot overrides in registration order")
	}
	registered.Variables[0] = "go-other-mutation"
	if snapshot, _ := service.Get(template.Key); snapshot.Variables[0] != "name" || len(service.List()) != 7 {
		t.Fatal("lookup exposed mutable registry state or duplicated an overridden default")
	}
	values := emailtemplates.Variables{"name": "Go <b>Reader</b> & co.", "url": "https://example.invalid/go?a=1&b=2", "label": "{{name}}", "data": "go space=eq",
		"when": time.Date(2026, 1, 2, 12, 0, 0, 0, time.Local)}
	result := service.Render(registered, values, "fr")
	wantHTML := `<p>Go &lt;b&gt;Reader&lt;/b&gt; &amp; co.</p><a title="go > elsewhere" href="https://example.invalid/go?a=1&amp;b=2">{{name}}</a><span data-value=go&#32;space&#61;eq></span>`
	if result.Subject != "Bonjour Go <b>Reader</b> & co." || result.Text != "Go <b>Reader</b> & co. go space=eq 1/2/2026 " || result.HTML == nil || *result.HTML != wantHTML {
		t.Fatal("localized rendering did not preserve plain, escaped and URI variable contexts")
	}
	values["url"] = "ftp://example.invalid/go-file"
	if blocked := service.Render(registered, values, "fr"); blocked.HTML == nil || !strings.Contains(*blocked.HTML, `href="#"`) {
		t.Fatal("unsupported link scheme was retained in the email")
	}
	if _, err := service.Send(t.Context(), "go-unknown", emailtemplates.SendOptions{Locale: "fr"}); !errors.Is(err, emailtemplates.ErrUnknownTemplate) ||
		!strings.Contains(err.Error(), "Modèle inconnu go-unknown.") {
		t.Fatal("unregistered template did not provide its localized failure")
	}
	if _, err := service.Send(t.Context(), template.Key, emailtemplates.SendOptions{}); !errors.Is(err, emailtemplates.ErrUnbonded) {
		t.Fatal("send succeeded without a configured transport")
	}
	transport := new(capture.Provider)
	if err := bond.Register[emails.Transport](registry, emails.Category, transport); err != nil {
		t.Fatal(err)
	}
	options := fixtureOptions(values, "fr")
	if sent, err := service.Send(t.Context(), template.Key, options); err != nil || len(sent.Accepted) != 3 || sent.MessageID == "" {
		t.Fatal("registered template did not send through the application's transport")
	}
	if records := transport.Messages(); len(records) != 1 || records[0].SubjectKey != template.SubjectKey || records[0].TextKey != template.TextKey ||
		records[0].HTMLKey != template.HTMLKey || records[0].ReplyTo == nil || records[0].ReplyTo.Address != options.ReplyTo.Address {
		t.Fatal("sending dropped template identity or reply metadata")
	}
	values["name"] = "go line\nsecond line"
	if _, err := service.Send(t.Context(), template.Key, options); !errors.Is(err, emailtemplates.ErrInvalidSubject) || len(transport.Messages()) != 1 {
		t.Fatal("multiline subject was forwarded to the mail transport")
	}
	service.Clear()
	if restored, found := service.Get(template.Key); !found || restored.SubjectKey != builtins[0].SubjectKey || len(service.List()) != 6 {
		t.Fatal("clearing overrides did not restore the built-in template")
	}
}

func TestTemplateMailpitLive(t *testing.T) {
	address := os.Getenv("MOLECULE_TEST_MAILPIT_URL")
	if address == "" {
		t.Skip("set MOLECULE_TEST_MAILPIT_URL for the isolated Mailpit fixture")
	}
	endpoint, err := url.Parse(address)
	if err != nil || endpoint.Hostname() != "127.0.0.1" || endpoint.User != nil {
		t.Fatal("template mail fixture requires the loopback Mailpit instance")
	}
	transport, err := smtp.New(smtp.Config{Host: "127.0.0.1", Port: 1025, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if err := bond.Register[emails.Transport](registry, emails.Category, transport); err != nil {
		t.Fatal(err)
	}
	service, err := emailtemplates.New(registry)
	if err != nil {
		t.Fatal(err)
	}
	suffix := strings.ToLower(rand.Text())
	const key = "go-template-mailpit"
	if err := service.Register(emailtemplates.Template{Key: key, SubjectKey: "go.mailpit.subject", DefaultSubject: "go-template-{{id}}",
		TextKey: "go.mailpit.text", DefaultText: "Hello {{name}}", HTMLKey: "go.mailpit.html", DefaultHTML: "<p>Hello {{name}}</p>"}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	options := fixtureOptions(emailtemplates.Variables{"id": suffix, "name": "Go <reader>"}, "")
	if sent, err := service.Send(ctx, key, options); err != nil || len(sent.Accepted) != 3 || len(sent.Rejected) != 0 || sent.MessageID == "" {
		t.Fatal("Mailpit did not accept the isolated rendered template")
	}
	client, err := nethttp.New(nethttp.Config{BaseURL: endpoint.String()})
	if err != nil {
		t.Fatal(err)
	}
	wantSubject := "go-template-" + suffix
	var id string
	for range 20 {
		results, _, err := httpclient.JSON[struct {
			Messages []struct{ ID, Subject string }
		}](ctx, client,
			httpclient.Request{URL: "/api/v1/search", Query: url.Values{"query": {"subject:" + wantSubject}}})
		if err != nil {
			t.Fatal("could not find the isolated message in the Mailpit API")
		}
		for _, message := range results.Messages {
			if message.Subject == wantSubject {
				id = message.ID
				break
			}
		}
		if id != "" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if id == "" {
		t.Fatal("accepted template email did not reach Mailpit")
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		response, err := client.Do(cleanup, httpclient.Request{Method: http.MethodDelete, URL: "/api/v1/messages", Body: map[string][]string{"IDs": {id}}})
		if err != nil || response.Status < 200 || response.Status >= 300 {
			t.Error("could not remove the isolated Mailpit fixture")
		}
	})
	message, _, err := httpclient.JSON[struct{ Subject, Text, HTML string }](ctx, client, httpclient.Request{URL: "/api/v1/message/" + url.PathEscape(id)})
	if err != nil || message.Subject != wantSubject || strings.TrimSpace(message.Text) != "Hello Go <reader>" ||
		strings.TrimSpace(message.HTML) != "<p>Hello Go &lt;reader&gt;</p>" {
		t.Fatal("Mailpit did not receive the rendered plain and HTML MIME parts")
	}
}

func TestTemplateHTMLContextsAndJSONFallback(t *testing.T) {
	template := emailtemplates.Template{DefaultSubject: "{{json}}", DefaultText: "{{cycle}}", HTMLKey: "go.guard.html",
		DefaultHTML: `<script type="text/plain" data-value="{{data}}">{{data}}</script><svg><text>{{data}}</text></svg><p data-value={{ data }}>{{json}}</p>`}
	cycle := map[string]any{}
	cycle["self"] = cycle
	rendered := emailtemplates.Render(template, emailtemplates.Variables{
		"data": "go reader", "json": map[string]any{"value": "go <text>"}, "cycle": cycle,
	}, nil, "")
	want := `<script type="text/plain" data-value=""></script><svg><text></text></svg><p data-value=go&#32;reader>{&quot;value&quot;:&quot;go &lt;text&gt;&quot;}</p>`
	if rendered.Subject != `{"value":"go <text>"}` || rendered.Text != "[object Object]" || rendered.HTML == nil || *rendered.HTML != want {
		t.Fatal("template contexts did not preserve JSON and plain attributes while excluding dynamic code and SVG content")
	}
}

func fixtureOptions(values emailtemplates.Variables, locale string) emailtemplates.SendOptions {
	return emailtemplates.SendOptions{From: mail.Address{Address: "go-template-sender@example.test"},
		To: []mail.Address{{Address: "go-template-to@example.test"}}, CC: []mail.Address{{Address: "go-template-cc@example.test"}},
		BCC: []mail.Address{{Address: "go-template-bcc@example.test"}}, ReplyTo: &mail.Address{Address: "go-template-reply@example.test"}, Variables: values, Locale: locale}
}
