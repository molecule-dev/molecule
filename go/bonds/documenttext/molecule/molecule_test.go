package molecule

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/documenttext/internal/doctest"
	"github.com/molecule-dev/molecule/go/core/documenttext"
)

func TestHostedPDFTextContractAndRefusals(t *testing.T) {
	fixture := doctest.Paged(2)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/services/pdf/to-text" ||
			r.Header.Get("Authorization") != "Bearer go-fixture" {
			t.Error("unexpected hosted document endpoint")
		}
		var payload struct {
			PDF     string
			Options *fields
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || payload.PDF != base64.StdEncoding.EncodeToString(fixture.Data) {
			t.Error("document bytes did not reach the hosted endpoint")
		}
		w.Header().Set("Content-Type", "application/json")
		switch n {
		case 1:
			if payload.Options != nil {
				t.Error("absent options should be omitted")
			}
			_, _ = w.Write([]byte(`{"text":"Go page 1","pages":[{"pageNumber":1,"text":"Go page 1"}],"pageCount":2,"pagesOmitted":1,"truncated":false,"info":{"title":"Go fixture"}}`))
		case 2, 3:
			if payload.Options == nil || payload.Options.Password == nil || *payload.Options.Password != "go-fixture-password" ||
				payload.Options.MaxPages != 1 || payload.Options.IncludePages == nil || *payload.Options.IncludePages {
				t.Error("provided options did not reach the hosted endpoint")
			}
			if n == 2 {
				w.Header().Set("Retry-After", "7")
				w.WriteHeader(http.StatusPaymentRequired)
				_, _ = w.Write([]byte(`{"errorKey":"broker.error.unrecognizedProviderDetails","code":"broker.error.budgetExceeded","error":"go-private-provider-body"}`))
			} else {
				_, _ = w.Write([]byte(`{"text":"","pages":[],"pageCount":2,"pagesOmitted":2,"truncated":false}`))
			}
		case 4:
			_, _ = w.Write([]byte(`{"text":"go-page","pageCount":2,"pages":[{"pageNumber":2,"text":"go-page"}],"pagesOmitted":1}`))
		case 5:
			_, _ = w.Write([]byte(`{"pageCount":2,"pages":[{"pageNumber":1,"text":"go-page"}],"pagesOmitted":1}`))
		case 6:
			_, _ = w.Write([]byte(`[]`))
		default:
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"errorKey":"broker.error.unrecognizedProviderDetails","code":{"reason":"go-private-provider-body"}}`))
		}
	}))
	defer server.Close()
	client, err := New(Config{APIKey: "go-fixture", ServicesURL: server.URL + "/api/v1/services"})
	if err != nil {
		t.Fatal(err)
	}
	out, err := client.Extract(t.Context(), fixture, documenttext.Options{})
	if err != nil || out.PageCount != 2 || out.PagesOmitted != 1 || len(out.Pages) != 1 || out.Text != "Go page 1" ||
		out.Info == nil || out.Info.Title != "Go fixture" {
		t.Fatal("typed hosted PDF extraction lost result metadata")
	}
	hidden, fixturePassword := false, "go-fixture-password"
	locked := fixture
	locked.Password = &fixturePassword
	options := documenttext.Options{MaxPages: 1, IncludePages: &hidden}
	_, err = client.Extract(t.Context(), locked, options)
	var refused *ServiceError
	if !errors.As(err, &refused) || refused.Status != http.StatusPaymentRequired || refused.Key != "broker.error.budgetExceeded" ||
		refused.RetryAfter == nil || *refused.RetryAfter != 7*time.Second || !strings.Contains(refused.Hint, "usage billing") ||
		strings.Contains(err.Error(), "go-private-provider-body") {
		t.Fatal("hosted PDF failure did not preserve a safe stable status and key")
	}
	out, err = client.Extract(t.Context(), locked, options)
	if err != nil || out.PageCount != 2 || out.PagesOmitted != 2 || out.Pages == nil || len(out.Pages) != 0 || out.Text != "" {
		t.Fatal("hosted PDF could not return empty text with the page list disabled")
	}
	_, err = client.Extract(t.Context(), fixture, documenttext.Options{})
	if !errors.As(err, &refused) || refused.Status != http.StatusBadGateway || refused.Key != "hostedServices.error.upstreamFailed" {
		t.Fatal("unexpected page numbering was accepted")
	}
	_, err = client.Extract(t.Context(), fixture, documenttext.Options{})
	if !errors.As(err, &refused) || refused.Status != http.StatusBadGateway || refused.Key != "hostedServices.error.upstreamFailed" {
		t.Fatal("a hosted extraction without the text field was accepted")
	}
	_, err = client.Extract(t.Context(), fixture, documenttext.Options{})
	if !errors.As(err, &refused) || refused.Status != http.StatusBadGateway || refused.Key != "hostedServices.error.upstreamFailed" {
		t.Fatal("a hosted extraction with a non-object response was accepted")
	}
	_, err = client.Extract(t.Context(), fixture, documenttext.Options{})
	if !errors.As(err, &refused) || refused.Status != http.StatusForbidden || refused.Key != "" || strings.Contains(err.Error(), "go-private-provider-body") {
		t.Fatal("an unrecognized upstream error was exposed")
	}
	_, err = client.Extract(t.Context(), documenttext.Input{Data: make([]byte, MaxPDFBytes+1)}, documenttext.Options{})
	if !errors.As(err, &refused) || refused.Status != http.StatusRequestEntityTooLarge || calls.Load() != 7 {
		t.Fatal("oversized document was sent to hosted services")
	}
	empty, long := "", strings.Repeat("🧪", documenttext.MaxPasswordChars/2+1)
	for _, test := range []struct {
		input   documenttext.Input
		options documenttext.Options
	}{
		{},
		{input: fixture, options: documenttext.Options{MaxPages: -1}},
		{input: fixture, options: documenttext.Options{MaxPages: documenttext.MaxPages + 1}},
		{input: documenttext.Input{Data: fixture.Data, Password: &empty}},
		{input: documenttext.Input{Data: fixture.Data, Password: &long}},
	} {
		if _, err := client.Extract(t.Context(), test.input, test.options); !errors.As(err, &refused) ||
			refused.Status != http.StatusBadRequest || refused.Key != "hostedServices.error.invalidInput" {
			t.Fatal("hosted PDF extraction accepted invalid local input")
		}
	}
	if calls.Load() != 7 {
		t.Fatal("invalid PDF extraction input contacted the hosted service")
	}
}
