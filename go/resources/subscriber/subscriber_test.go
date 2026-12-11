package subscriber

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/database"
)

func TestSubscriberUtilityContract(t *testing.T) {
	for _, fixture := range []struct {
		channel Channel
		address string
		valid   bool
	}{
		{Email, "go-fixture+events@example.com", true}, {Email, "go-fixture\u2028@example.com", false},
		{SMS, "+15005550006", true}, {SMS, "+05005550006", false},
		{Webhook, "HTTPS://go-hooks.example.com/receive", true}, {Webhook, "https://go-user@go-hooks.example.com/", false},
	} {
		if !IsChannel(fixture.channel) || IsValidAddress(fixture.channel, fixture.address) != fixture.valid {
			t.Fatal("channel-specific address validation diverged")
		}
	}
	if IsChannel("go-invalid") || !IsStatus(Pending) || !IsStatus(Confirmed) || !IsStatus(Unsubscribed) || IsStatus("go-invalid") {
		t.Fatal("channel or status guards accepted invalid public values")
	}
	for _, fixture := range []struct{ request, bytes int }{{0, 32}, {10, 10}} {
		value, err := GenerateToken(fixture.request)
		decoded, decodeErr := base64.RawURLEncoding.Strict().DecodeString(value)
		if err != nil || decodeErr != nil || len(decoded) != fixture.bytes {
			t.Fatal("subscriber token did not preserve its requested byte size")
		}
	}
	if _, err := GenerateToken(-1); err == nil {
		t.Fatal("invalid token size did not produce an error")
	}
	if len(ParseMetadata(json.RawMessage(`42`))) != 0 || len(ParseMetadata(json.RawMessage(`{"incomplete":`))) != 0 ||
		string(ParseMetadata(json.RawMessage(" [\"go-array\"]\n"))) != `["go-array"]` {
		t.Fatal("invalid or structured metadata was normalized incorrectly")
	}
	const credential = "go-fixture-private-capability"
	view, err := ToPublicSubscriber(database.Record{"id": "6f6ef635-c68c-43ab-b990-31b6bb62f0bb", "channel": "email", "status": "pending",
		"address": "go-fixture@example.com", "confirmToken": credential, "unsubscribeToken": credential, "metadata": `{"source":"go-existing"}`})
	encoded, marshalErr := json.Marshal(view)
	if err != nil || marshalErr != nil || strings.Contains(string(encoded), credential) || string(view.Metadata) != `{"source":"go-existing"}` {
		t.Fatal("public subscriber projection lost metadata or exposed a capability")
	}
	structured, err := ToPublicSubscriber(database.Record{"id": view.ID, "channel": "email", "status": "pending",
		"address": "go-fixture@example.com", "metadata": map[string]any{"source": []string{"go-jsonb"}}})
	if err != nil || string(structured.Metadata) != `{"source":["go-jsonb"]}` {
		t.Fatal("public subscriber projection lost native structured metadata")
	}
}
