package conformance_test

import (
	"encoding/json"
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

	"github.com/molecule-dev/molecule/go/bonds/channel/messenger"
	"github.com/molecule-dev/molecule/go/bonds/channel/whatsapp"
	"github.com/molecule-dev/molecule/go/core/channel"
	"github.com/molecule-dev/molecule/go/core/webhook"
)

func TestPublishedMetaChannels(t *testing.T) {
	dir := os.Getenv("MOLECULE_TEST_META_CHANNEL_NODE_DIR")
	if dir == "" {
		t.Skip("requires the published Messenger and WhatsApp providers")
	}
	if !filepath.IsAbs(dir) {
		t.Fatal("use an absolute path for the channel providers")
	}
	for _, name := range []string{"messenger", "whatsapp"} {
		t.Run(name, func(t *testing.T) { compareMetaChannel(t, dir, name) })
	}
}

func compareMetaChannel(t *testing.T, dir, name string) {
	t.Helper()
	var requests atomic.Int32
	wire := make(chan map[string]any, 10)
	path, response := "/v22.0/me/messages", `{"message_id":"go-meta-message"}`
	raw := `[{"entry":[{"messaging":[{"sender":{"id":"go-sender"},"message":{"text":"Go message","quick_reply":{"payload":"go-next"},"attachments":[{"type":"image","payload":{"url":"https://example.invalid/go-picture.jpg"}}]}}]}]},{"entry":[{"messaging":[{"sender":{"id":"go-sender"},"postback":{"payload":"go-command","title":"Go command"}}]}]},{"entry":[{"messaging":[{"sender":{"id":"go-sender"},"delivery":{"mids":["go-received"]}}]}]},{"entry":[{"messaging":[{"sender":{"id":"go-sender"},"read":{"watermark":1796904000}}]}]}]`
	calls := 4
	if name == "whatsapp" {
		path, response = "/v22.0/go-phone/messages", `{"messages":[{"id":"go-meta-message"}]}`
		raw = `[{"entry":[{"changes":[{"value":{"messages":[{"from":"go-sender","type":"interactive","interactive":{"list_reply":{"id":"go-list","title":"Go list"}}}]}}]}]},{"entry":[{"changes":[{"value":{"messages":[{"from":"go-sender","type":"document","document":{"filename":"go.pdf","mime_type":"application/pdf","caption":"Go file"}}]}}]}]},{"entry":[{"changes":[{"value":{"messages":[{"from":"go-sender","type":"location","location":{"latitude":51.5,"longitude":-0.12,"name":"Go place","address":"Go street"}}]}}]}]},{"entry":[{"changes":[{"value":{"metadata":{"display_phone_number":"go-contact"},"statuses":[{"id":"go-meta-message","status":"delivered"}]}}]}]}]`
		calls++
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		request := int(requests.Add(1))
		bearer := r.Header.Get("Authorization") == "Bearer "+fixtureToken && r.URL.RawQuery == ""
		authenticated := bearer
		if name == "messenger" && request > calls {
			authenticated = r.URL.Query().Get("access_token") == fixtureToken && r.Header.Get("Authorization") == ""
		}
		if r.URL.Path != path || r.Method != http.MethodPost || !authenticated || r.Header.Get("Content-Type") != "application/json" {
			t.Error("Meta channel request differed from the expected authenticated endpoint")
		}
		var body map[string]any
		if json.NewDecoder(r.Body).Decode(&body) != nil {
			t.Error("Meta channel did not send JSON")
		}
		if request <= calls*2 {
			wire <- body
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, response)
	}))
	defer server.Close()
	const subject = "go-recipient"
	template := whatsapp.Template{Name: "go-template", Language: "en", BodyParameters: []string{"Go fixture"}}
	clock := func() time.Time { return time.Unix(1796904000, 0).UTC() }
	var provider channel.Provider
	var err error
	if name == "messenger" {
		provider, err = messenger.New(messenger.Config{BaseURL: server.URL, PageAccessToken: fixtureToken, AppSecret: fixtureSecret, Clock: clock})
	} else {
		provider, err = whatsapp.New(whatsapp.Config{BaseURL: server.URL, AccessToken: fixtureToken, PhoneNumberID: "go-phone", AppSecret: fixtureSecret, Clock: clock})
	}
	if err != nil {
		t.Fatal("could not configure Meta channel fixture")
	}
	buttons := []channel.Button{{Label: "Go one", Value: "go-one"}, {Label: "Go two", Value: "go-two"},
		{Label: "Go three", Value: "go-three"}, {Label: "Go four", Value: "go-four"}}
	messages := []channel.Outbound{
		{Kind: channel.Text, Text: "go-plain"},
		{Kind: channel.Rich, Text: "go-button", Buttons: buttons[:1]},
		{Kind: channel.Rich, Text: "go-menu", Buttons: buttons},
		{Kind: channel.Media, Text: "go-caption-fallback", Attachments: []channel.Attachment{
			{Filename: "go-image.webp", URL: "https://example.invalid/go-image.webp", ContentType: "image/png"},
		}},
	}
	type result struct {
		Sent     []channel.SendResult
		Events   []channel.Inbound
		Features channel.Features
	}
	native := result{Features: provider.ListSupportedFeatures()}
	for _, message := range messages {
		receipt, err := provider.SendMessage(t.Context(), subject, message)
		if err != nil {
			t.Fatal("could not send the Go Meta channel fixture")
		}
		native.Sent = append(native.Sent, receipt)
	}
	if phone, ok := provider.(*whatsapp.Provider); ok {
		receipt, err := phone.SendTemplate(t.Context(), subject, template)
		if err != nil {
			t.Fatal("could not send the WhatsApp template fixture")
		}
		native.Sent = append(native.Sent, receipt)
	}
	var payloads []json.RawMessage
	if json.Unmarshal([]byte(raw), &payloads) != nil {
		t.Fatal("invalid synthetic Meta webhook payload")
	}
	signatures := make([]string, 0, len(payloads))
	for _, body := range payloads {
		signature := "sha256=" + webhook.Sign(body, []byte(fixtureSecret))
		headers := http.Header{"X-Hub-Signature-256": {signature}}
		event, err := channel.DecodeVerified(provider, headers, body)
		if err != nil || json.Unmarshal(body, &event.Payload) != nil {
			t.Fatal("Go did not authenticate and decode a Meta webhook")
		}
		native.Events = append(native.Events, event)
		signatures = append(signatures, signature)
	}
	input, _ := json.Marshal(messages)
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedMetaChannel)
	command.Dir = dir
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_META_KIND=" + name, "GO_META_URL=" + server.URL,
		"GO_META_TOKEN=" + fixtureToken, "GO_META_SECRET=" + fixtureSecret, "GO_META_SEND=" + string(input),
		"GO_META_EVENTS=" + raw, "GO_META_SIGNATURES=" + strings.Join(signatures, ",")}
	output, err := command.Output()
	var published result
	if err != nil || json.Unmarshal(output, &published) != nil || len(published.Sent) != calls || len(published.Events) != len(payloads) {
		t.Fatal("the published Meta channel did not complete the loopback lifecycle")
	}
	for index := range native.Sent {
		native.Sent[index].DeliveredAt = time.Time{}
		published.Sent[index].DeliveredAt = time.Time{}
	}
	for index := range native.Events {
		native.Events[index].ReceivedAt = time.Time{}
		published.Events[index].ReceivedAt = time.Time{}
	}
	if !reflect.DeepEqual(native, published) || requests.Load() != int32(calls*2) {
		t.Fatal("Meta channel returned different feature, inbound, or receipt values")
	}
	bodies := make([]map[string]any, 0, calls*2)
	for range calls * 2 {
		bodies = append(bodies, <-wire)
	}
	for index := range calls {
		if !reflect.DeepEqual(bodies[index], bodies[index+calls]) {
			t.Fatalf("Meta channel request %d differed from the published provider", index+1)
		}
	}
}

const publishedMetaChannel = `
import assert from 'node:assert/strict';
const env=process.env;
const {createProvider}=await import('@molecule/api-channel-'+env.GO_META_KIND);
const provider=createProvider({apiBaseUrl:env.GO_META_URL,pageAccessToken:env.GO_META_TOKEN,
  accessToken:env.GO_META_TOKEN,appSecret:env.GO_META_SECRET,phoneNumberId:'go-phone'});
const sent=[];
for(const message of JSON.parse(env.GO_META_SEND)) sent.push(await provider.sendMessage('go-recipient',message));
if(env.GO_META_KIND==='whatsapp') sent.push(await provider.sendMessage('go-recipient',{
 kind:'rich',payload:{template:{name:'go-template',language:'en',bodyParameters:['Go fixture']}}
}));
const signatures=env.GO_META_SIGNATURES.split(',');
const events=JSON.parse(env.GO_META_EVENTS).map((event,i)=>{
 const body=JSON.stringify(event);
 assert.equal(provider.verifyWebhookSignature({'X-Hub-Signature-256':signatures[i]},body),true);
 return provider.parseInbound(event);
});
process.stdout.write(JSON.stringify({sent,events,features:provider.listSupportedFeatures()}));
`
