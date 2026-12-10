package slack_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/channel/slack"
	"github.com/molecule-dev/molecule/go/core/channel"
	"github.com/molecule-dev/molecule/go/core/webhook"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func TestSlackPublishedTypeScriptInterchange(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_SLACK_NODE_DIR")
	if fixture == "" {
		t.Skip("set MOLECULE_TEST_SLACK_NODE_DIR to the pinned npm fixture")
	}
	const token = "go-slack-fixture-token"
	const secret = "go-slack-fixture-signing"
	const stamp = "1796637600"
	const delivered = stamp + ".123456"
	now := time.Unix(1796637600, 0).UTC()
	var mu sync.Mutex
	var posts []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/chat.postMessage" || r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer "+token {
			t.Error("unexpected Slack protocol request")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		body, err := decodeSlackPost(r)
		if err != nil {
			t.Errorf("decode Slack SDK request: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		posts = append(posts, body)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch body["channel"] {
		case "go-rejected":
			_, _ = w.Write([]byte(`{"ok":false,"error":"go-vendor-private-marker"}`))
		case "go-missing-ts":
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			_, _ = w.Write([]byte(`{"ok":true,"ts":"` + delivered + `"}`))
		}
	}))
	defer server.Close()
	provider, err := slack.New(slack.Config{BaseURL: server.URL, BotToken: token, SigningSecret: secret, Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	message := channel.Outbound{
		Kind: channel.Rich, Text: "go–note", ThreadID: "go-thread", Buttons: []channel.Button{{Label: "Open", Value: "go-action"}},
		Attachments: []channel.Attachment{
			{Filename: "go-card.png", ContentType: "image/png", Caption: "go-image", URL: "https://example.test/go-card.png"},
			{Filename: "go-notes.pdf", URL: "https://example.test/go-notes.pdf", Data: []byte("inline-unused")},
		},
	}
	result, err := provider.SendMessage(t.Context(), "go-channel", message)
	if err != nil || result.MessageID != delivered || !result.DeliveredAt.Equal(now.Add(123*time.Millisecond)) {
		t.Fatalf("Slack delivery receipt = %+v, %v", result, err)
	}
	for _, recipient := range []string{"go-rejected", "go-missing-ts"} {
		if _, err := provider.SendMessage(t.Context(), recipient, channel.Outbound{Kind: channel.Text, Text: "go-notice"}); !errors.Is(err, channel.ErrUpstream) {
			t.Fatalf("Slack vendor rejected message classification for %s = %v", recipient, err)
		}
	}
	event := `{"type":"event_callback","event":{"user":"go-user","channel":"go-room","thread_ts":"go-thread","text":"go–message","ts":"` + delivered + `"}}`
	form := "command=%2Fgo-fixture&user_id=go-user&text=wrong&text=go%20command"
	signed := func(stamp, body string) http.Header {
		return http.Header{"x-Slack-Signature": {"v0=" + webhook.Sign([]byte("v0:"+stamp+":"+body), []byte(secret))},
			"x-Slack-Request-Timestamp": {stamp}}
	}
	eventHeaders := signed(stamp, event)
	goEvent, err := channel.DecodeVerified(provider, eventHeaders, []byte(event))
	if err != nil {
		t.Fatal(err)
	}
	goForm, err := channel.DecodeVerified(provider, signed(stamp, form), []byte(form))
	if err != nil {
		t.Fatal(err)
	}
	goSlash, err := provider.ParseInbound([]byte(`{"command":"","user_id":"","text":"go-fallback"}`))
	if err != nil {
		t.Fatal(err)
	}
	input, err := json.Marshal(map[string]any{
		"token": token, "secret": secret, "stamp": stamp, "event": event, "form": form, "message": message,
		"signature": eventHeaders["x-Slack-Signature"][0], "url": server.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "-e", publishedSlackScript)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(input)
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("published Slack contract: %v\n%s", err, output)
	}
	var reference struct {
		Features           channel.Features
		Delivery           channel.SendResult
		Event, Form, Slash channel.Inbound
	}
	if err := json.Unmarshal(output, &reference); err != nil {
		t.Fatalf("decode published Slack fixture output: %v", err)
	}
	var decodedEvent any
	if err := json.Unmarshal([]byte(event), &decodedEvent); err != nil {
		t.Fatal(err)
	}
	goEvent.Payload = decodedEvent
	if !reflect.DeepEqual(reference.Event, goEvent) || !sameSlash(reference.Form, goForm) ||
		!sameSlash(reference.Slash, goSlash) || reference.Features != provider.ListSupportedFeatures() || reference.Delivery != result {
		t.Fatalf("Slack outputs differ: reference %+v, Go event %+v, form %+v, object %+v", reference, goEvent, goForm, goSlash)
	}
	earlier := strconv.FormatInt(now.Unix()-301, 10)
	malformed := "+" + stamp
	if provider.VerifyWebhookSignature(signed(earlier, event), []byte(event)) || provider.VerifyWebhookSignature(signed(malformed, event), []byte(event)) ||
		provider.VerifyWebhookSignature(eventHeaders, append([]byte(event), ' ')) {
		t.Fatal("Go accepted a replay, a malformed timestamp, or a modified raw body")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(posts) != 6 || !reflect.DeepEqual(posts[:3], posts[3:]) {
		t.Fatalf("Go and the published Slack SDK transmitted different application payloads: %v", posts)
	}
}

func sameSlash(reference, goMessage channel.Inbound) bool {
	return reference.From == goMessage.From && reference.Channel == goMessage.Channel &&
		reference.Text == goMessage.Text && reference.ThreadID == goMessage.ThreadID
}

func decodeSlackPost(request *http.Request) (map[string]any, error) {
	body := make(map[string]any)
	if strings.HasPrefix(request.Header.Get("Content-Type"), "application/json") {
		return body, json.NewDecoder(request.Body).Decode(&body)
	}
	if err := request.ParseForm(); err != nil {
		return nil, err
	}
	for key, values := range request.PostForm {
		if key == "blocks" || key == "attachments" {
			var decoded any
			if err := json.Unmarshal([]byte(values[0]), &decoded); err != nil {
				return nil, err
			}
			body[key] = decoded
		} else {
			body[key] = values[0]
		}
	}
	return body, nil
}

func TestSlackDefaultCredentialsAndCredentialSafeFailures(t *testing.T) {
	t.Setenv("SLACK_BOT_TOKEN", "go-local-slack-bot")
	t.Setenv("SLACK_SIGNING_SECRET", "go-local-slack-signing")
	now := time.Unix(1796637600, 0).UTC().Add(999 * time.Millisecond)
	clock := func() time.Time { return now }
	provider, err := slack.New(slack.Config{Clock: clock})
	if err != nil {
		t.Fatal(err)
	}
	raw := []byte("command=%2Fgo-fixture")
	stamp := strconv.FormatInt(now.Unix()-300, 10)
	signature := webhook.Sign(append([]byte("v0:"+stamp+":"), raw...), []byte("go-local-slack-signing"))
	header := http.Header{"X-Slack-Request-Timestamp": {stamp}, "X-Slack-Signature": {"v0=" + signature}}
	if !provider.VerifyWebhookSignature(header, raw) {
		t.Fatal("the signed command on Slack's five-minute boundary must be accepted")
	}
	header.Set("X-Slack-Signature", "v0="+strings.ToUpper(signature))
	if provider.VerifyWebhookSignature(header, raw) {
		t.Fatal("the exact Slack signature uses lowercase hexadecimal")
	}
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte("go-private-vendor-error-data"))
	}))
	defer api.Close()
	custom, err := slack.New(slack.Config{BaseURL: api.URL, Clock: clock})
	if err != nil {
		t.Fatal(err)
	}
	if err := custom.Probe(t.Context()); !errors.Is(err, channel.ErrUnconfigured) {
		t.Fatalf("custom API URL must use explicitly supplied outbound credentials: %v", err)
	}
	explicit, err := slack.New(slack.Config{BaseURL: api.URL, BotToken: "go-explicit-token", Clock: clock})
	if err != nil {
		t.Fatal(err)
	}
	err = explicit.Probe(t.Context())
	var failed *vendorwire.Failure
	if !errors.As(err, &failed) || failed.Status != http.StatusTooManyRequests || strings.Contains(err.Error(), "go-private-vendor-error-data") {
		t.Fatalf("HTTP failure should retain only safe details: %v", err)
	}
}

const publishedSlackScript = `
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import SDK from '@slack/web-api'
import { createProvider } from '@molecule/api-channel-slack'
const value = JSON.parse(readFileSync(0, 'utf8'))
Date.now = () => Number(value.stamp) * 1000
const provider = createProvider({ signingSecret: value.secret,
  webClient: new SDK.WebClient(value.token, { slackApiUrl: value.url + '/', retryConfig: { retries: 0 } }) })
const mixedHeaders = { 'x-Slack-Signature': value.signature, 'X-Slack-Request-Timestamp': value.stamp }
assert.equal(provider.verifyWebhookSignature(mixedHeaders, Buffer.from(value.event)), true)
assert.equal(provider.verifyWebhookSignature(mixedHeaders, value.event + ' '), false)
const delivery = await provider.sendMessage('go-channel', value.message)
await assert.rejects(provider.sendMessage('go-rejected', { kind: 'text', text: 'go-notice' }), /^Error: Slack rejected chat.postMessage\.$/)
await assert.rejects(provider.sendMessage('go-missing-ts', { kind: 'text', text: 'go-notice' }), /^Error: Slack chat.postMessage response missing ts$/)
process.stdout.write(JSON.stringify({ delivery, features: provider.listSupportedFeatures(),
  event: provider.parseInbound(JSON.parse(value.event)), form: provider.parseInbound(value.form),
  slash: provider.parseInbound({ command: '', user_id: '', text: 'go-fallback' }) }))
`
