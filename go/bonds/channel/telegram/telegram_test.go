package telegram

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/channel"
)

func TestTelegramPublishedChannel(t *testing.T) {
	const bot, secret = "go-bot-fixture", "go-webhook-fixture"
	t.Setenv("CHANNEL_TELEGRAM_BOT_TOKEN", bot)
	t.Setenv("CHANNEL_TELEGRAM_WEBHOOK_SECRET", secret)
	expected := []string{
		`{"chat_id":"go-chat","message_thread_id":42,"parse_mode":"HTML","text":"go-text","reply_markup":{"inline_keyboard":[[{"text":"Go next","callback_data":"go-next"}]]}}`,
		`{"chat_id":"go-chat","photo":"https://example.invalid/go-picture.jpg","caption":"Go photo"}`,
		`{"chat_id":"go-chat","document":"https://example.invalid/go-document.pdf","parse_mode":"HTML","caption":"Go document"}`,
	}
	paths := []string{"sendMessage", "sendPhoto", "sendDocument"}
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		index := int(requests.Add(1)-1) % len(paths)
		if r.Method != http.MethodPost || r.URL.Path != "/bot"+bot+"/"+paths[index] || r.Header.Get("Content-Type") != "application/json" {
			t.Error("Telegram used a different Bot API operation or media type")
		}
		var actual, fixture any
		if json.NewDecoder(r.Body).Decode(&actual) != nil || json.Unmarshal([]byte(expected[index]), &fixture) != nil ||
			!reflect.DeepEqual(actual, fixture) {
			t.Error("Telegram message fields differed from the Bot API contract")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true,"result":{"message_id":123,"date":1796904000}}`)
	}))
	defer server.Close()
	clock := time.Unix(1796904000, 0).UTC()
	p, err := New(Config{BaseURL: server.URL, Clock: func() time.Time { return clock }})
	if err != nil {
		t.Fatal(err)
	}
	messages := []channel.Outbound{
		{Kind: channel.Rich, Text: "go-text", ThreadID: " 42 ", Buttons: []channel.Button{{Label: "Go next", Value: "go-next"}}},
		{Kind: channel.Media, Attachments: []channel.Attachment{{Filename: "go.jpg", URL: "https://example.invalid/go-picture.jpg", Caption: "Go photo"}}},
		{Kind: channel.Media, Text: "Go document", Attachments: []channel.Attachment{{Filename: "go.pdf", URL: "https://example.invalid/go-document.pdf"}}},
	}
	const inbound = `[{"message":{"chat":{"id":-42},"photo":[{"file_id":"go-small"},{"file_id":"go-large","file_unique_id":"go-retain"}],"document":{"file_name":"go.pdf","mime_type":"application/pdf"},"caption":"Go caption","date":1796904000,"message_thread_id":0}},{"edited_message":{"from":{"id":58},"text":"go-edit"}},{"channel_post":{"chat":{"id":-57},"text":"go-post"}},{"edited_channel_post":{"chat":{"id":-57},"text":"go-edit-post"}},{"callback_query":{"from":{"id":64},"message":{"message_thread_id":42},"data":"go-next"}},{"inline_query":{"from":{"id":77},"query":"go-search"}}]`
	var updates []json.RawMessage
	if json.Unmarshal([]byte(inbound), &updates) != nil {
		t.Fatal("invalid synthetic Telegram updates")
	}
	native := struct {
		Outbound []channel.SendResult
		Inbound  []channel.Inbound
		Features channel.Features
	}{Features: p.ListSupportedFeatures()}
	for _, message := range messages {
		receipt, err := p.SendMessage(t.Context(), "go-chat", message)
		if err != nil || receipt.MessageID != "123" || !receipt.DeliveredAt.Equal(clock) {
			t.Fatal("Telegram did not decode the message receipt")
		}
		native.Outbound = append(native.Outbound, receipt)
	}
	headers := http.Header{"X-Telegram-Bot-Api-Secret-Token": {secret}}
	for _, update := range updates {
		message, err := p.DecodeAuthenticated(headers, update)
		if err != nil || json.Unmarshal(update, &message.Payload) != nil {
			t.Fatal("Telegram did not decode an authenticated update")
		}
		message.ReceivedAt = time.Time{}
		native.Inbound = append(native.Inbound, message)
	}
	if native.Inbound[0].From != "-42" || native.Inbound[0].ThreadID != "0" || len(native.Inbound[0].Attachments) != 2 {
		t.Fatal("Telegram lost the channel sender, topic ID, or attachments")
	}
	t.Run("published_provider", func(t *testing.T) {
		reference := os.Getenv("MOLECULE_TEST_TELEGRAM_NODE_DIR")
		if reference == "" {
			t.Skip("requires the published Telegram provider")
		}
		if !filepath.IsAbs(reference) {
			t.Fatal("use an absolute Telegram reference path")
		}
		data, err := json.Marshal(messages)
		if err != nil {
			t.Fatal("could not encode synthetic messages")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", telegramPublished)
		command.Dir = reference
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_TELEGRAM_URL=" + server.URL,
			"CHANNEL_TELEGRAM_BOT_TOKEN=" + bot, "CHANNEL_TELEGRAM_WEBHOOK_SECRET=" + secret,
			"GO_TELEGRAM_MESSAGES=" + string(data), "GO_TELEGRAM_UPDATES=" + inbound}
		output, err := command.Output()
		published := native
		published.Inbound = nil
		published.Outbound = nil
		if err != nil || json.Unmarshal(output, &published) != nil {
			t.Fatal("published Telegram verification did not finish")
		}
		for index := range published.Inbound {
			published.Inbound[index].ReceivedAt = time.Time{}
		}
		if !reflect.DeepEqual(native, published) || requests.Load() != 6 {
			t.Fatal("Go did not match the six published update variants or outbound results")
		}
	})
}

const telegramPublished = `
import assert from 'node:assert/strict';
import {createProvider} from '@molecule/api-channel-telegram';
const provider=createProvider({apiBaseUrl:process.env.GO_TELEGRAM_URL});
const updates=JSON.parse(process.env.GO_TELEGRAM_UPDATES);
const secret=process.env.CHANNEL_TELEGRAM_WEBHOOK_SECRET;
const outbound=[];
for(const message of JSON.parse(process.env.GO_TELEGRAM_MESSAGES)) outbound.push(await provider.sendMessage('go-chat',message));
assert.equal(provider.verifyWebhookSignature({'X-Telegram-Bot-Api-Secret-Token':secret},JSON.stringify(updates[0])),true);
assert.equal(provider.verifyWebhookSignature({'X-Telegram-Bot-Api-Secret-Token':'go-wrong'},JSON.stringify(updates[0])),false);
const inbound=updates.map(update=>provider.parseInbound(update));
process.stdout.write(JSON.stringify({outbound,inbound,features:provider.listSupportedFeatures()}));
`

func TestTelegramCredentialBoundary(t *testing.T) {
	const key, secret = "go-private-token", "go-private-webhook"
	var redirected atomic.Int32
	destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirected.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer destination.Close()
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, destination.URL, http.StatusTemporaryRedirect)
	}))
	defer source.Close()
	config := Config{BotToken: key, WebhookSecret: secret, BaseURL: source.URL}
	p, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(config)
	if err != nil {
		t.Fatal("could not encode Telegram options")
	}
	inspection := string(encoded) + fmt.Sprintf("%+v %#v %#v", config, config, p)
	if strings.Contains(inspection, key) || strings.Contains(inspection, secret) {
		t.Fatal("Telegram formatting exposed a credential")
	}
	_, err = p.SendMessage(t.Context(), "go-chat", channel.Outbound{Text: "go-redirect"})
	if err == nil || redirected.Load() != 0 || strings.Contains(err.Error(), key) {
		t.Fatal("Telegram followed a redirect or exposed its bot token")
	}
	headers := http.Header{"X-Telegram-Bot-Api-Secret-Token": {secret, secret}}
	if _, err := p.DecodeAuthenticated(headers, []byte(`{}`)); !errors.Is(err, channel.ErrUnauthorized) {
		t.Fatal("Telegram accepted ambiguous authentication")
	}
	if _, err := p.ParseInbound([]byte(`{"message":{"from":{"id":9007199254740992}}}`)); !errors.Is(err, channel.ErrInvalidMessage) {
		t.Fatal("Telegram accepted a sender outside the safe integer range")
	}
}
