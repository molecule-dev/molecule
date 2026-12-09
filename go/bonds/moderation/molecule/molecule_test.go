package molecule

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/moderation"
)

func TestMoleculeModerationProtocol(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input payload
		if json.NewDecoder(r.Body).Decode(&input) != nil || r.Method != "POST" || r.Header.Get("Authorization") != "Bearer go-moderation-token" {
			t.Error("Molecule classifier request broke method, authorization, or body")
			w.WriteHeader(400)
			return
		}
		switch r.URL.Path {
		case "/services/moderation/check":
			if input.Content == "go-limit" {
				w.WriteHeader(402)
				fmt.Fprint(w, `{"errorKey":"broker.error.budgetExceeded","error":"go-moderation-token"}`)
				return
			}
			if input.Content != "go-message" || len(input.Categories) != 1 || input.Categories[0] != "harassment" || input.Threshold == nil || *input.Threshold != 0.5 {
				t.Error("options did not reach the hosted moderation service")
			}
		case "/services/moderation/check-image":
			if input.MIMEType != "image/jpeg" || input.Image != "ChQ=" {
				t.Error("Molecule image bytes or default MIME type changed")
			}
		default:
			w.WriteHeader(404)
			return
		}
		fmt.Fprint(w, `{"flagged":false,"categories":[{"category":"harassment","score":0.01,"flagged":false}],"reasoning":"go-result"}`)
	}))
	defer srv.Close()
	client, err := New(Config{APIKey: "go-moderation-token", ServicesURL: srv.URL + "/services"})
	if err != nil {
		t.Fatal(err)
	}
	threshold := 0.5
	result, err := client.Check(t.Context(), "go-message", moderation.Options{Threshold: &threshold, Categories: []string{"harassment"}})
	if err != nil || result.Flagged || len(result.Categories) != 1 || result.Reasoning != "go-result" {
		t.Fatal("Molecule hosted response envelope changed")
	}
	if result, err := client.CheckImage(t.Context(), []byte{10, 20}, moderation.ImageOptions{}); err != nil || result.Flagged {
		t.Fatal("Molecule image classifier returned an invalid result")
	}
	var serviceErr *ServiceError
	if _, err := client.Check(t.Context(), "go-limit", moderation.Options{}); !errors.As(err, &serviceErr) || serviceErr.Status != 402 ||
		serviceErr.ErrorKey != "broker.error.budgetExceeded" || strings.Contains(err.Error(), "go-moderation-token") {
		t.Fatal("structured broker error was not retained safely")
	}
	if _, err := client.Check(t.Context(), strings.Repeat("🎵", MaxTextChars/2+1), moderation.Options{}); !errors.As(err, &serviceErr) || serviceErr.Status != 413 {
		t.Fatal("UTF-16 text limit was not enforced locally")
	}
	if _, err := client.CheckImage(t.Context(), make([]byte, MaxImageBytes+1), moderation.ImageOptions{}); !errors.As(err, &serviceErr) || serviceErr.Status != 413 {
		t.Fatal("image size limit was not enforced locally")
	}
	if _, err := New(Config{ServicesURL: "http://public.example.test/services"}); err == nil {
		t.Fatal("public cleartext provider URL was accepted")
	}
	if _, err := New(Config{ServicesURL: "http://host.docker.internal:3000/services"}); err != nil {
		t.Fatal("trusted private development gateway was rejected")
	}
}

func TestMoleculeModerationFailureStatusAndRetryHint(t *testing.T) {
	const key = "go-synthetic-moderation-credential"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request payload
		if json.NewDecoder(r.Body).Decode(&request) != nil || r.Header.Get("Authorization") != "Bearer "+key {
			t.Error("moderation request lost the contract fixture credential")
		}
		switch request.Content {
		case "go-rate-limit":
			w.Header().Set("Retry-After", "2.5")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = fmt.Fprintf(w, `{"code":"broker.error.rateLimited","message":%q}`, key)
		case "go-paused":
			w.Header().Set("Retry-After", "Sat, 01 Jan 2000 00:00:00 GMT")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = fmt.Fprint(w, `{"errorKey":"broker.error.goFixtureDetail","code":"broker.error.rateLimited"}`)
		case "go-shape":
			_, _ = fmt.Fprint(w, `{"flagged":false,"categories":"go-invalid-shape"}`)
		case "go-array":
			_, _ = fmt.Fprint(w, `[]`)
		default:
			_, _ = fmt.Fprint(w, `{"flagged":false,"categories":[{"score":3,"flagged":false}]}`)
		}
	}))
	defer server.Close()
	client, err := New(Config{APIKey: key, ServicesURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	var serviceErr *ServiceError
	if _, err := client.Check(t.Context(), "go-rate-limit", moderation.Options{}); !errors.As(err, &serviceErr) ||
		serviceErr.Status != 429 || serviceErr.ErrorKey != "broker.error.rateLimited" || serviceErr.RetryAfter == nil ||
		*serviceErr.RetryAfter != 3*time.Second || strings.Contains(err.Error(), key) {
		t.Fatal("a hosted refusal lost its classification, safe retry hint, or secret redaction")
	}
	if _, err := client.Check(t.Context(), "go-paused", moderation.Options{}); !errors.As(err, &serviceErr) || serviceErr.Status != 503 ||
		serviceErr.ErrorKey != "" || serviceErr.RetryAfter == nil || *serviceErr.RetryAfter != 0 {
		t.Fatal("an unrecognized provider error escaped the allowlist or a past retry date was misclassified")
	}
	t.Setenv("MOLECULE_API_KEY", "")
	inactive, err := New(Config{ServicesURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := inactive.Check(t.Context(), "go-unconfigured", moderation.Options{}); !errors.As(err, &serviceErr) ||
		!errors.Is(err, moderation.ErrMissingKey) || serviceErr.Status != 401 || serviceErr.ErrorKey != "hostedServices.error.tokenInvalid" {
		t.Fatal("a missing project binding lost its stable configuration error")
	}
	for _, input := range []struct{ content, key string }{
		{"go-shape", "hostedServices.error.invalidResponse"},
		{"go-array", ""},
		{"go-invalid-category", "hostedServices.error.invalidResponse"},
	} {
		if _, err := client.Check(t.Context(), input.content, moderation.Options{}); !errors.As(err, &serviceErr) ||
			serviceErr.Status != http.StatusBadGateway || serviceErr.ErrorKey != input.key || serviceErr.RetryAfter != nil {
			t.Fatal("an unusable success response had the wrong typed gateway failure")
		}
	}
	server.Close()
	if _, err := client.Check(t.Context(), "go-network", moderation.Options{}); !errors.As(err, &serviceErr) ||
		serviceErr.Status != http.StatusBadGateway || serviceErr.ErrorKey != "" {
		t.Fatal("a transport failure did not return a safe gateway status")
	}
}

func TestMoleculeModerationCredentialLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_MODERATION_VENDOR") != "1" || os.Getenv("MOLECULE_API_KEY") == "" {
		t.Skip("requires an opted-in Molecule project moderation token")
	}
	client, err := New(Config{})
	if err != nil {
		t.Fatal("could not configure hosted Molecule moderation")
	}
	result, err := client.Check(t.Context(), "go-test: a quiet garden has two yellow flowers", moderation.Options{})
	if err != nil || result.Flagged || len(result.Categories) == 0 {
		t.Fatalf("hosted Molecule moderation did not score the harmless text: %v", err)
	}
}
