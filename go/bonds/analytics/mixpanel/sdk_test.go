package mixpanel

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	sdk "github.com/mixpanel/mixpanel-go"
)

func TestMixpanelSDKClient(t *testing.T) {
	const token = "go-mixpanel-test-project-token"
	const distinctID = "go-mixpanel-test-person"
	const event = "go-mixpanel-test-sdk-event"
	var foreign, tracks, increments, aliases atomic.Int32
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		foreign.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer redirect.Close()
	var responseStatus atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			t.Error("the SDK used an unexpected ingestion method")
		}
		switch status := responseStatus.Load(); status {
		case 307:
			http.Redirect(w, r, redirect.URL, int(status))
			return
		case 400, 200:
			w.WriteHeader(int(status))
			_, _ = io.WriteString(w, `{"status":0,"error":"`+token+`"}`)
			return
		case -1:
			_, _ = io.WriteString(w, `42`)
			return
		}
		var payload []map[string]any
		if r.Header.Get("Content-Type") == "application/x-www-form-urlencoded" {
			var identity map[string]any
			if r.ParseForm() != nil || json.Unmarshal([]byte(r.PostForm.Get("data")), &identity) != nil {
				t.Error("could not decode the SDK's profile request")
			}
			payload = []map[string]any{identity}
		} else if json.NewDecoder(r.Body).Decode(&payload) != nil {
			t.Error("could not decode the SDK's event request")
		}
		if len(payload) != 1 {
			t.Error("the SDK did not send one operation")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		data := payload[0]
		switch strings.TrimRight(r.URL.Path, "/") {
		case "/track":
			props, _ := data["properties"].(map[string]any)
			if props["token"] != token || props["distinct_id"] != distinctID {
				t.Error("the SDK event escaped its project or person scope")
			}
			switch data["event"] {
			case event:
				tracks.Add(1)
				_, _ = io.WriteString(w, `1`)
			case "$create_alias":
				if props["alias"] != "go-test-alias" {
					t.Error("the SDK reversed the public alias arguments")
				}
				aliases.Add(1)
				_, _ = io.WriteString(w, `1`)
			default:
				t.Error("the SDK sent an unexpected event")
			}
		case "/engage":
			addition, _ := data["$add"].(map[string]any)
			if data["$token"] != token || data["$distinct_id"] != distinctID || addition["go-views"] != float64(2) {
				t.Error("the SDK did not send the scoped profile increment")
			}
			increments.Add(1)
			_, _ = io.WriteString(w, `{"status":1}`)
		default:
			t.Error("the SDK used an unexpected ingestion route")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	t.Setenv("MIXPANEL_TOKEN", token)
	t.Setenv("MIXPANEL_HOST", server.URL)
	if _, err := NewSDKClient("", redirect.URL); err == nil {
		t.Fatal("an unrelated SDK origin inherited the project token")
	}
	client, err := NewSDKClient("", "")
	if err != nil {
		t.Fatal(err)
	}
	initial := map[string]any{"go-property": "go-value"}
	message := client.NewEvent(event, distinctID, initial)
	data, err := json.Marshal(message)
	if err != nil || len(initial) != 1 || strings.Contains(string(data), token) || strings.Contains(fmt.Sprintf("%+v %#v", client, client), token) {
		t.Fatal("building an SDK event exposed credentials or mutated caller properties")
	}
	batch := []*sdk.Event{message}
	ctx := t.Context()
	if err := client.Track(ctx, batch); err != nil || tracks.Load() != 1 || message.Properties["token"] != nil {
		t.Fatal("the SDK did not deliver the event or mutated the caller payload")
	}
	if err := client.Alias(ctx, distinctID, "go-test-alias"); err != nil || aliases.Load() != 1 {
		t.Fatal("the SDK did not perform the scoped alias")
	}
	if err := client.PeopleIncrement(ctx, distinctID, map[string]int{"go-views": 2}); err != nil || increments.Load() != 1 {
		t.Fatal("the SDK did not increment the requested profile property")
	}
	for _, status := range []int32{400, 200, 307, -1} {
		responseStatus.Store(status)
		if err := client.Track(ctx, batch); err == nil || strings.Contains(err.Error(), token) || foreign.Load() != 0 {
			t.Fatal("the SDK exposed a rejected request or followed a redirect")
		}
		if err := client.PeopleIncrement(ctx, distinctID, map[string]int{"go-views": 2}); err == nil || strings.Contains(err.Error(), token) || foreign.Load() != 0 {
			t.Fatal("the SDK accepted an invalid profile acknowledgement or exposed upstream content")
		}
	}
}
