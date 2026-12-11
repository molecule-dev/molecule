package discord

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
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
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/channel"
)

func TestDiscordPublishedChannel(t *testing.T) {
	const bot = "go-discord-token"
	t.Setenv("CHANNEL_DISCORD_BOT_TOKEN", bot)
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	key := hex.EncodeToString(public)
	t.Setenv("CHANNEL_DISCORD_PUBLIC_KEY", key)
	messages := make(chan map[string]any, 2)
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v10/channels/go-channel/messages" || r.Method != http.MethodPost ||
			r.Header.Get("Authorization") != "Bot "+bot || r.Header.Get("Content-Type") != "application/json" {
			t.Error("Discord did not use the expected REST path, method and credentials")
		}
		var body map[string]any
		if json.NewDecoder(r.Body).Decode(&body) != nil {
			t.Error("Discord did not send a JSON message")
		}
		if requests.Add(1) <= 2 {
			messages <- body
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"go-post","timestamp":"2026-12-10T10:00:00Z"}`)
	}))
	defer server.Close()
	clock := time.Date(2026, 12, 10, 10, 0, 0, 0, time.UTC)
	provider, err := New(Config{BaseURL: server.URL + "/api/v10", Clock: func() time.Time { return clock }})
	if err != nil {
		t.Fatal(err)
	}
	message := channel.Outbound{
		Kind: channel.Rich, Text: "go-discord-hello", ThreadID: "go-thread",
		Buttons:     []channel.Button{{Label: "Go next", Value: "go-next"}},
		Attachments: []channel.Attachment{{URL: "https://example.invalid/go-image.jpg", ContentType: "image/jpeg", Caption: "Go image"}},
	}
	receipt, err := provider.SendMessage(t.Context(), "go-channel", message)
	if err != nil || receipt.MessageID != "go-post" || !receipt.DeliveredAt.Equal(clock) {
		t.Fatal("Discord did not decode the outbound receipt")
	}
	raw := []byte(`{"type":2,"channel":{"id":"go-thread"},"channel_id":"go-other","member":{"user":{"id":"go-member"}},"user":{"id":"go-user"},"data":{"name":"go-action"},"message":{"attachments":[{"filename":"go-doc.pdf","content_type":"application/pdf","url":"https://example.invalid/go-doc.pdf"}]}}`)
	timeHeader := strconv.FormatInt(clock.Unix(), 10)
	signature := hex.EncodeToString(ed25519.Sign(private, append([]byte(timeHeader), raw...)))
	headers := http.Header{"X-Signature-Ed25519": {signature}, "X-Signature-Timestamp": {timeHeader}}
	event, err := channel.DecodeVerified(provider, headers, raw)
	if err != nil || event.Text != "/go-action" || event.ThreadID != "go-thread" || event.From != "go-member" {
		t.Fatal("Discord did not preserve the signed command and thread")
	}
	nativeBody := <-messages
	mentions, ok := nativeBody["allowed_mentions"].(map[string]any)
	if !ok || !reflect.DeepEqual(mentions["parse"], []any{}) {
		t.Fatal("Discord did not disable automatic mentions")
	}
	delete(nativeBody, "allowed_mentions")
	if requests.Load() != 1 {
		t.Fatal("Discord sent more than one message")
	}
	t.Run("published_provider", func(t *testing.T) {
		dir := os.Getenv("MOLECULE_TEST_DISCORD_NODE_DIR")
		if dir == "" {
			t.Skip("requires the published Discord channel provider")
		}
		if !filepath.IsAbs(dir) {
			t.Fatal("use an absolute Discord reference path")
		}
		input, err := json.Marshal(message)
		if err != nil {
			t.Fatal("could not encode the synthetic Discord message")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", discordPublished)
		command.Dir = dir
		command.Env = []string{
			"PATH=" + os.Getenv("PATH"), "GO_DISCORD_ENDPOINT=" + server.URL + "/api/v10", "CHANNEL_DISCORD_BOT_TOKEN=" + bot,
			"CHANNEL_DISCORD_PUBLIC_KEY=" + key, "GO_DISCORD_MESSAGE=" + string(input), "GO_DISCORD_RAW=" + string(raw),
			"GO_DISCORD_TIMESTAMP=" + timeHeader, "GO_DISCORD_SIGNATURE=" + signature,
		}
		output, err := command.Output()
		var published struct {
			Outbound channel.SendResult
			Inbound  channel.Inbound
			Features channel.Features
		}
		if err != nil || json.Unmarshal(output, &published) != nil {
			t.Fatal("published Discord request and signature check did not finish")
		}
		event.ReceivedAt = time.Time{}
		published.Inbound.ReceivedAt = time.Time{}
		var payload any
		if json.Unmarshal(raw, &payload) != nil {
			t.Fatal("synthetic payload is invalid")
		}
		event.Payload = payload
		if !reflect.DeepEqual(nativeBody, <-messages) || !reflect.DeepEqual(event, published.Inbound) ||
			published.Outbound != receipt || published.Features != provider.ListSupportedFeatures() {
			t.Fatal("Go differed from the published Discord payload or response")
		}
	})
}

const discordPublished = `
import assert from 'node:assert/strict';
import {createProvider} from '@molecule/api-channel-discord';
const provider=createProvider({apiBaseUrl:process.env.GO_DISCORD_ENDPOINT});
const body=process.env.GO_DISCORD_RAW;
const headers={'X-Signature-Timestamp':process.env.GO_DISCORD_TIMESTAMP,'X-Signature-Ed25519':process.env.GO_DISCORD_SIGNATURE};
assert.equal(provider.verifyWebhookSignature(headers,body),true);
assert.equal(provider.verifyWebhookSignature(headers,body+' '),false);
const outbound=await provider.sendMessage('go-channel',JSON.parse(process.env.GO_DISCORD_MESSAGE));
const inbound=provider.parseInbound(JSON.parse(body));
const features=provider.listSupportedFeatures();
process.stdout.write(JSON.stringify({outbound,inbound,features}));
`

func TestDiscordCredentialBoundary(t *testing.T) {
	const key = "go-private-bot-fixture"
	var redirected atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirected.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer target.Close()
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		http.Redirect(w, request, target.URL, http.StatusTemporaryRedirect)
	}))
	defer source.Close()
	config := Config{BotToken: key, BaseURL: source.URL}
	provider, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), key) || strings.Contains(fmt.Sprintf("%+v %#v %#v", config, config, provider), key) {
		t.Fatal("Discord config or provider formatting exposed credentials")
	}
	_, err = provider.SendMessage(t.Context(), "go-channel", channel.Outbound{Kind: channel.Text, Text: "go-redirect"})
	if err == nil || redirected.Load() != 0 || strings.Contains(err.Error(), key) {
		t.Fatal("Discord followed a redirect or exposed credentials")
	}
	t.Setenv("CHANNEL_DISCORD_BOT_TOKEN", "")
	unconfigured, err := New(Config{BaseURL: source.URL})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := unconfigured.SendMessage(t.Context(), "go-channel", channel.Outbound{Kind: channel.Text, Text: "go-unconfigured"}); !errors.Is(err, channel.ErrUnconfigured) {
		t.Fatal("Discord did not report a missing credential")
	}
}
