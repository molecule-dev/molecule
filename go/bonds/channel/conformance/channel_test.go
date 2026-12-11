package conformance_test

import (
	"context"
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
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/channel/capture"
	"github.com/molecule-dev/molecule/go/bonds/channel/discord"
	"github.com/molecule-dev/molecule/go/bonds/channel/messenger"
	"github.com/molecule-dev/molecule/go/bonds/channel/slack"
	"github.com/molecule-dev/molecule/go/bonds/channel/telegram"
	"github.com/molecule-dev/molecule/go/bonds/channel/whatsapp"
	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/channel"
	"github.com/molecule-dev/molecule/go/core/webhook"
)

var fixtureTime = time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)

func currentFixtureTime() time.Time { return fixtureTime }

const fixtureToken = "go-local-auth"
const fixtureSecret = "go-local-sign"

func stub(t *testing.T, path, authentication, response string, check func(map[string]any)) *httptest.Server {
	t.Helper()
	handler := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if r.Method != "POST" || r.URL.Path != path || r.Header.Get("Authorization") != authentication ||
			json.NewDecoder(r.Body).Decode(&body) != nil {
			t.Error("channel vendor received an unexpected protocol request")
			w.WriteHeader(400)
			return
		}
		check(body)
		_, _ = io.WriteString(w, response)
	}))
	t.Cleanup(handler.Close)
	return handler
}

func TestSlackChannelProtocol(t *testing.T) {
	api := stub(t, "/chat.postMessage", "Bearer "+fixtureToken, `{"ok":true,"ts":"1796637600.123456"}`, func(body map[string]any) {
		if body["channel"] != "go-channel" || body["thread_ts"] != "go-thread" || body["text"] != "go-notice" ||
			len(array(body["blocks"])) != 2 || len(array(body["attachments"])) != 1 {
			t.Error("Slack message mapping lost rich content or thread identity")
		}
	})
	bond, err := slack.New(slack.Config{BaseURL: api.URL, BotToken: fixtureToken, SigningSecret: fixtureSecret, Clock: currentFixtureTime})
	if err != nil {
		t.Fatal(err)
	}
	message := channel.Outbound{Kind: channel.Rich, Text: "go-notice", ThreadID: "go-thread",
		Buttons:     []channel.Button{{Label: "Go fixture", Value: "go-button"}},
		Attachments: []channel.Attachment{{ContentType: "image/png", URL: "https://example.test/go-file.png"}},
	}
	result, err := bond.SendMessage(t.Context(), "go-channel", message)
	if err != nil || result.MessageID != "1796637600.123456" || result.DeliveredAt.IsZero() {
		t.Fatal("Slack send did not preserve the provider's message ID")
	}
	raw := []byte(`{"type":"event_callback","event":{"user":"go-user","thread_ts":"go-thread","text":"go-message"}}`)
	stamp := strconv.FormatInt(fixtureTime.Unix(), 10)
	verified := func(value string, raw []byte) http.Header {
		return http.Header{"X-Slack-Request-Timestamp": {value},
			"X-Slack-Signature": {"v0=" + webhook.Sign(append([]byte("v0:"+value+":"), raw...), []byte(fixtureSecret))}}
	}
	event, err := channel.DecodeVerified(bond, verified(stamp, raw), raw)
	if err != nil || event.From != "go-user" || event.ThreadID != "go-thread" || event.Text != "go-message" {
		t.Fatal("Slack event did not authenticate and normalize")
	}
	old := strconv.FormatInt(fixtureTime.Add(-6*time.Minute).Unix(), 10)
	if bond.VerifyWebhookSignature(verified(old, raw), raw) || bond.VerifyWebhookSignature(verified(stamp, raw), []byte("{}")) {
		t.Fatal("old or modified Slack event was accepted")
	}
	form := []byte("command=%2Fgo-fixture&user_id=go-user&text=go-input")
	if event, err := channel.DecodeVerified(bond, verified(stamp, form), form); err != nil || event.Text != "/go-fixture go-input" {
		t.Fatal("Slack slash command did not parse the authenticated form")
	}
}

func TestDiscordChannelProtocol(t *testing.T) {
	api := stub(t, "/channels/go-channel/messages", "Bot "+fixtureToken, `{"id":"go-discord-receipt","timestamp":"2026-12-07T10:00:00Z"}`, func(body map[string]any) {
		if body["content"] != "go-message" || len(array(body["components"])) != 2 ||
			len(array(body["embeds"])) != 1 || object(body["allowed_mentions"]) == nil {
			t.Error("Discord message lost content, components, embedded media, or mention controls")
		}
	})
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	bond, err := discord.New(discord.Config{BaseURL: api.URL, BotToken: fixtureToken, PublicKey: hex.EncodeToString(public), Clock: currentFixtureTime})
	if err != nil {
		t.Fatal(err)
	}
	message := channel.Outbound{Kind: channel.Rich, Text: "go-message",
		Attachments: []channel.Attachment{{URL: "https://example.test/go-image.jpg", ContentType: "image/jpeg"}},
	}
	for i := range 6 {
		message.Buttons = append(message.Buttons, channel.Button{Label: "Go fixture", Value: fmt.Sprint("go-button-", i)})
	}
	result, err := bond.SendMessage(t.Context(), "go-channel", message)
	if err != nil || result.MessageID != "go-discord-receipt" || !result.DeliveredAt.Equal(fixtureTime) {
		t.Fatal("Discord message receipt was not decoded")
	}
	raw := []byte(`{"type":3,"channel_id":"go-channel","member":{"user":{"id":"go-user"}},"data":{"custom_id":"go-button"},"message":{"attachments":[{"filename":"go-test.pdf","content_type":"application/pdf","url":"https://example.test/go-test.pdf"}]}}`)
	stamp := strconv.FormatInt(fixtureTime.Unix(), 10)
	signature := hex.EncodeToString(ed25519.Sign(private, append([]byte(stamp), raw...)))
	headers := http.Header{"X-Signature-Ed25519": {signature}, "X-Signature-Timestamp": {stamp}}
	got, err := channel.DecodeVerified(bond, headers, raw)
	if err != nil || got.Text != "go-button" || got.From != "go-user" || got.ThreadID != "go-channel" || len(got.Attachments) != 1 {
		t.Fatal("Discord interaction did not verify and normalize")
	}
	headers.Add("X-Signature-Timestamp", stamp)
	if _, err := channel.DecodeVerified(bond, headers, raw); !errors.Is(err, channel.ErrUnauthorized) {
		t.Fatal("Discord accepted an ambiguous security header")
	}
}

func TestTelegramChannelProtocol(t *testing.T) {
	api := stub(t, "/bot"+fixtureToken+"/sendPhoto", "", `{"ok":true,"result":{"message_id":123,"date":1796637600}}`, func(body map[string]any) {
		if body["chat_id"] != "go-channel" || body["photo"] != "https://example.test/go-image.png" ||
			body["message_thread_id"] != float64(42) || body["caption"] != "go-image" || object(body["reply_markup"]) == nil {
			t.Error("Telegram media, caption, forum topic, or keyboard mapping changed")
		}
	})
	bond, err := telegram.New(telegram.Config{BaseURL: api.URL, BotToken: fixtureToken, WebhookSecret: fixtureSecret, Clock: currentFixtureTime})
	if err != nil {
		t.Fatal(err)
	}
	message := channel.Outbound{Kind: channel.Media, Text: "go-image", ThreadID: "42",
		Attachments: []channel.Attachment{{Filename: "go-image.png", URL: "https://example.test/go-image.png"}},
		Buttons:     []channel.Button{{Label: "Go fixture", Value: "go-next"}},
	}
	result, err := bond.SendMessage(t.Context(), "go-channel", message)
	if err != nil || result.MessageID != "123" || !result.DeliveredAt.Equal(fixtureTime) {
		t.Fatal("Telegram photo receipt did not preserve the message ID or timestamp")
	}
	raw := []byte(`{"callback_query":{"from":{"id":123},"message":{"message_thread_id":42},"data":"go-next"}}`)
	headers := http.Header{"X-Telegram-Bot-Api-Secret-Token": {fixtureSecret}}
	if _, err := channel.DecodeVerified(bond, headers, raw); !errors.Is(err, channel.ErrUnauthorized) {
		t.Fatal("Telegram header authentication was conflated with body signing")
	}
	got, err := bond.DecodeAuthenticated(headers, raw)
	if err != nil || got.From != "123" || got.Text != "go-next" || got.ThreadID != "42" {
		t.Fatal("Telegram callback did not authenticate and normalize")
	}
	headers.Set("X-Telegram-Bot-Api-Secret-Token", "invalid")
	if _, err := bond.DecodeAuthenticated(headers, raw); !errors.Is(err, channel.ErrUnauthorized) {
		t.Fatal("incorrect Telegram secret was accepted")
	}
}

func TestWhatsAppChannelProtocol(t *testing.T) {
	api := stub(t, "/v22.0/go-phone/messages", "Bearer "+fixtureToken, `{"messages":[{"id":"go-whatsapp-receipt"}]}`, func(body map[string]any) {
		if body["messaging_product"] != "whatsapp" || body["recipient_type"] != "individual" || body["to"] != "go-recipient" ||
			body["type"] != "template" || object(body["template"])["name"] != "go-template" ||
			len(array(object(body["template"])["components"])) != 1 {
			t.Error("WhatsApp template was not rendered with parameters")
		}
	})
	bond, err := whatsapp.New(whatsapp.Config{BaseURL: api.URL, PhoneNumberID: "go-phone", AccessToken: fixtureToken, AppSecret: fixtureSecret, Clock: currentFixtureTime})
	if err != nil {
		t.Fatal(err)
	}
	result, err := bond.SendTemplate(t.Context(), "go-recipient", whatsapp.Template{Name: "go-template", Language: "en", BodyParameters: []string{"go-fixture"}})
	if err != nil || result.MessageID != "go-whatsapp-receipt" {
		t.Fatal("WhatsApp receipt did not decode")
	}
	raw := []byte(`{"entry":[{"changes":[{"value":{"messages":[{"from":"go-sender","type":"interactive","interactive":{"button_reply":{"id":"go-button"}}}]}}]}]}`)
	got, err := channel.DecodeVerified(bond, metaSignature(raw), raw)
	if err != nil || got.From != "go-sender" || got.Text != "go-button" {
		t.Fatal("WhatsApp signed interactive event was not normalized")
	}
}

func TestMessengerChannelProtocol(t *testing.T) {
	api := stub(t, "/v22.0/me/messages", "Bearer "+fixtureToken, `{"message_id":"go-messenger-receipt"}`, func(body map[string]any) {
		if object(body["recipient"])["id"] != "go-recipient" || body["messaging_type"] != "RESPONSE" ||
			len(array(object(body["message"])["quick_replies"])) != 4 {
			t.Error("Messenger did not fall back to quick replies for four buttons")
		}
	})
	bond, err := messenger.New(messenger.Config{BaseURL: api.URL, PageAccessToken: fixtureToken, AppSecret: fixtureSecret, Clock: currentFixtureTime})
	if err != nil {
		t.Fatal(err)
	}
	message := channel.Outbound{Kind: channel.Rich, Text: "go-fixture"}
	for i := range 4 {
		message.Buttons = append(message.Buttons, channel.Button{Label: "Go button", Value: fmt.Sprint("go-reply-", i)})
	}
	result, err := bond.SendMessage(t.Context(), "go-recipient", message)
	if err != nil || result.MessageID != "go-messenger-receipt" {
		t.Fatal("Messenger receipt did not decode")
	}
	raw := []byte(`{"entry":[{"messaging":[{"sender":{"id":"go-sender"},"message":{"text":"go-visible","quick_reply":{"payload":"go-reply"},"attachments":[{"type":"image","payload":{"url":"https://example.test/go-image.jpg"}}]}}]}]}`)
	got, err := channel.DecodeVerified(bond, metaSignature(raw), raw)
	if err != nil || got.From != "go-sender" || got.Text != "go-reply" || len(got.Attachments) != 1 || got.Attachments[0].ContentType != "image/*" {
		t.Fatal("Messenger webhook did not preserve quick reply and attachment data")
	}
	if _, err := channel.DecodeVerified(bond, metaSignature(raw), []byte("{}")); !errors.Is(err, channel.ErrUnauthorized) {
		t.Fatal("modified Messenger payload was accepted")
	}
}

func metaSignature(raw []byte) http.Header {
	return http.Header{"X-Hub-Signature-256": {"sha256=" + webhook.Sign(raw, []byte(fixtureSecret))}}
}

func TestMetaChannelCredentialDefaultsAndRedaction(t *testing.T) {
	t.Setenv("CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN", fixtureToken)
	t.Setenv("CHANNEL_MESSENGER_APP_SECRET", fixtureSecret)
	t.Setenv("CHANNEL_WHATSAPP_ACCESS_TOKEN", fixtureToken)
	t.Setenv("CHANNEL_WHATSAPP_APP_SECRET", fixtureSecret)
	t.Setenv("CHANNEL_WHATSAPP_PHONE_NUMBER_ID", "go-phone")
	const alternative = "http://127.0.0.1:1"
	payload := []byte(`{"go-synthetic":true}`)
	for _, provider := range []struct {
		name string
		open func(string) (liveChannel, error)
	}{
		{"messenger", func(endpoint string) (liveChannel, error) { return messenger.New(messenger.Config{BaseURL: endpoint}) }},
		{"whatsapp", func(endpoint string) (liveChannel, error) { return whatsapp.New(whatsapp.Config{BaseURL: endpoint}) }},
	} {
		t.Run(provider.name, func(t *testing.T) {
			official, err := provider.open("")
			if err != nil || !official.VerifyWebhookSignature(metaSignature(payload), payload) {
				t.Fatal("official endpoint did not use the application's webhook secret")
			}
			formatted := fmt.Sprintf("%v %+v %#v", official, official, official)
			if strings.Contains(formatted, fixtureToken) || strings.Contains(formatted, fixtureSecret) {
				t.Fatal("provider formatting exposed a credential")
			}
			testProvider, err := provider.open(alternative)
			if err != nil || testProvider.VerifyWebhookSignature(metaSignature(payload), payload) ||
				!errors.Is(testProvider.Probe(t.Context()), channel.ErrUnconfigured) {
				t.Fatal("an alternate endpoint inherited a real endpoint's credentials")
			}
		})
	}
	for _, config := range []any{
		messenger.Config{PageAccessToken: fixtureToken, AppSecret: fixtureSecret},
		whatsapp.Config{AccessToken: fixtureToken, AppSecret: fixtureSecret, PhoneNumberID: "go-phone"},
	} {
		encoded, err := json.Marshal(config)
		if err != nil || strings.Contains(string(encoded), fixtureToken) || strings.Contains(string(encoded), fixtureSecret) ||
			strings.Contains(string(encoded), "go-phone") || strings.Contains(fmt.Sprintf("%+v %#v", config, config), fixtureSecret) {
			t.Fatal("channel config serialization exposed a credential")
		}
	}
	if len(messenger.SecretDefinitions()) != 2 || len(whatsapp.SecretDefinitions()) != 3 {
		t.Fatal("channel bond secret declarations are incomplete")
	}
}

func object(value any) map[string]any {
	result, _ := value.(map[string]any)
	return result
}

func array(value any) []any {
	result, _ := value.([]any)
	return result
}

type activitySink func(context.Context, activity.Event) error

func (s activitySink) Record(ctx context.Context, event activity.Event) error { return s(ctx, event) }

func TestChannelCapture(t *testing.T) {
	var item activity.Event
	provider := capture.New(capture.Config{Sink: activitySink(func(_ context.Context, event activity.Event) error {
		item = event
		return errors.New("capture fixture failure")
	})})
	result, err := provider.SendMessage(t.Context(), "go-recipient", channel.Outbound{Kind: channel.Text, Text: "go-fixture"})
	if err != nil || !strings.HasPrefix(result.MessageID, "captured-") || item.Status != activity.Captured || item.Type != activity.Channel ||
		item.Payload != nil || item.Recipient != "" {
		t.Fatal("activity capture did not preserve the caller result or default to minimal payload")
	}
}

type liveChannel interface {
	channel.Provider
	Probe(context.Context) error
}

func TestChannelCredentialsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_CHANNEL_VENDOR") != "1" {
		t.Skip("live sandbox channel verification is opt-in")
	}
	t.Run("slack", func(t *testing.T) {
		token := os.Getenv("SLACK_BOT_TOKEN")
		if token == "" {
			t.Skip("sandbox credential absent")
		}
		provider, err := slack.New(slack.Config{BotToken: token})
		verifyChannel(t, provider, err, os.Getenv("MOLECULE_TEST_SLACK_CHANNEL_ID"))
	})
	t.Run("discord", func(t *testing.T) {
		token := os.Getenv("CHANNEL_DISCORD_BOT_TOKEN")
		if token == "" {
			t.Skip("sandbox credential absent")
		}
		provider, err := discord.New(discord.Config{BotToken: token})
		verifyChannel(t, provider, err, os.Getenv("MOLECULE_TEST_DISCORD_CHANNEL_ID"))
	})
	t.Run("telegram", func(t *testing.T) {
		token := os.Getenv("CHANNEL_TELEGRAM_BOT_TOKEN")
		if token == "" {
			t.Skip("sandbox credential absent")
		}
		provider, err := telegram.New(telegram.Config{BotToken: token})
		verifyChannel(t, provider, err, os.Getenv("MOLECULE_TEST_TELEGRAM_CHAT_ID"))
	})
	t.Run("whatsapp", func(t *testing.T) {
		token, phone := os.Getenv("CHANNEL_WHATSAPP_ACCESS_TOKEN"), os.Getenv("CHANNEL_WHATSAPP_PHONE_NUMBER_ID")
		if token == "" || phone == "" {
			t.Skip("sandbox credential or phone binding absent")
		}
		provider, err := whatsapp.New(whatsapp.Config{AccessToken: token, PhoneNumberID: phone})
		verifyChannel(t, provider, err, os.Getenv("MOLECULE_TEST_WHATSAPP_RECIPIENT"))
	})
	t.Run("messenger", func(t *testing.T) {
		token := os.Getenv("CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN")
		if token == "" {
			t.Skip("sandbox credential absent")
		}
		provider, err := messenger.New(messenger.Config{PageAccessToken: token})
		verifyChannel(t, provider, err, os.Getenv("MOLECULE_TEST_MESSENGER_RECIPIENT"))
	})
}

func verifyChannel(t *testing.T, provider liveChannel, err error, destination string) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	if err := provider.Probe(ctx); err != nil {
		t.Fatalf("read-only credential probe failed: %v", err)
	}
	if destination == "" {
		t.Log("verified sandbox authentication using a read-only request")
		return
	}
	event := channel.Outbound{Kind: channel.Text, Text: fmt.Sprintf("go-channel-verification-%d", time.Now().UnixNano())}
	if result, err := provider.SendMessage(ctx, destination, event); err != nil || result.MessageID == "" {
		t.Fatalf("isolated sandbox message was not acknowledged: %v", err)
	}
	t.Log("verified sandbox authentication and an isolated go-prefixed message")
}
