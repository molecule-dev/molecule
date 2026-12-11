package twilio

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/sms"
)

func TestPublishedTwilioDeliveryStates(t *testing.T) {
	directory := os.Getenv("MOLECULE_TEST_TWILIO_NODE_DIR")
	if directory == "" {
		t.Skip("requires the pinned published Twilio SMS bond")
	}
	if !filepath.IsAbs(directory) {
		t.Fatal("use an absolute path for the Twilio fixture")
	}
	account := "AC" + strings.Repeat("0123456789abcdef", 2)
	const fixtureAuth = "go-local-twilio-fixture"
	prefix := "/2010-04-01/Accounts/" + account + "/Messages/"
	type message struct {
		SID     string `json:"sid"`
		Status  string `json:"status"`
		Updated string `json:"date_updated"`
		Error   string `json:"error_message,omitempty"`
	}
	fixtures := map[string]message{
		"go-queued":   {SID: "go-queued", Status: "scheduled", Updated: "Mon, 07 Dec 2026 10:00:00 GMT"},
		"go-canceled": {SID: "go-canceled", Status: "canceled", Updated: "Mon, 07 Dec 2026 10:00:00 GMT", Error: "go-canceled-by-sender"},
		"go-read":     {SID: "go-read", Status: "read", Updated: "Mon, 07 Dec 2026 12:30:00 +0230"},
		"go-iso":      {SID: "go-iso", Status: "delivered", Updated: "2026-12-07T12:30:00.123+02:30"},
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, password, ok := r.BasicAuth()
		if !ok || user != account || password != fixtureAuth || r.Method != http.MethodGet {
			t.Error("the client did not send the expected authenticated status request")
			http.Error(w, "Fixture refusal", http.StatusBadRequest)
			return
		}
		path, scoped := strings.CutPrefix(r.URL.Path, prefix)
		name, jsonPath := strings.CutSuffix(path, ".json")
		value, exists := fixtures[name]
		if !scoped || !jsonPath || !exists {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(value)
	}))
	defer server.Close()
	const program = `
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
const {account,auth,prefix,names,stub}=JSON.parse(readFileSync(0,'utf8'));
const endpoint = new URL(stub);
assert.equal(endpoint.protocol,'http:');
assert.equal(endpoint.hostname,'127.0.0.1');
const require = createRequire(import.meta.url);
const axios = createRequire(require.resolve('twilio'))('axios').default;
const transport = axios.getAdapter('http');
axios.defaults.adapter = config => {
  const url = new URL(config.url);
  assert.equal(url.origin,'https://api.twilio.com');
  assert.ok(names.some(name=>url.pathname===prefix+name+'.json'));
  return transport({...config,url:endpoint.origin+url.pathname});
};
const {createProvider}=await import('@molecule/api-sms-twilio');
const p=createProvider({accountSid:account, authToken:auth});
const statuses={};
for (const name of names) statuses[name]=await p.getStatus(name);
process.stdout.write(JSON.stringify(statuses));
`
	input, err := json.Marshal(map[string]any{
		"account": account, "auth": fixtureAuth, "prefix": prefix, "stub": server.URL,
		"names": []string{"go-queued", "go-canceled", "go-read", "go-iso"},
	})
	if err != nil {
		t.Fatal("could not prepare the synthetic delivery states")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program)
	command.Dir = directory
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC"}
	command.Stdin = bytes.NewReader(input)
	output, err := command.Output()
	var expected map[string]sms.Delivery
	if err != nil || json.Unmarshal(output, &expected) != nil || len(expected) != len(fixtures) {
		t.Fatal("the published Twilio provider did not finish the offline delivery fixture")
	}
	provider, err := New(Config{BaseURL: server.URL, AccountSID: account, AuthToken: fixtureAuth})
	if err != nil {
		t.Fatal(err)
	}
	for name, want := range expected {
		t.Run(name, func(t *testing.T) {
			got, err := provider.GetStatus(ctx, name)
			if err != nil || !reflect.DeepEqual(got, want) {
				t.Fatal("Go and the published provider differed on the delivery status")
			}
		})
	}
}
