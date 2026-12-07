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
			_, _ = w.Write([]byte(`{"text":"Go page 1","pages":[{"pageNumber":1,"text":"Go page 1"}],"pageCount":2,"pagesOmitted":1,"truncated":false}`))
		case 2:
			if payload.Options == nil || payload.Options.Password == nil || *payload.Options.Password != "go-fixture-password" ||
				payload.Options.MaxPages != 1 || payload.Options.IncludePages == nil || *payload.Options.IncludePages {
				t.Error("provided options did not reach the hosted endpoint")
			}
			w.WriteHeader(402)
			_, _ = w.Write([]byte(`{"errorKey":"broker.error.budgetExceeded","error":"go-private-provider-body"}`))
		default:
			_, _ = w.Write([]byte(`{"pageCount":2,"pages":[{"pageNumber":2,"text":"go-page"}],"pagesOmitted":1}`))
		}
	}))
	defer server.Close()
	client, err := New(Config{APIKey: "go-fixture", ServicesURL: server.URL + "/api/v1/services"})
	if err != nil {
		t.Fatal(err)
	}
	out, err := client.Extract(t.Context(), fixture, documenttext.Options{})
	if err != nil || out.PageCount != 2 || out.PagesOmitted != 1 || len(out.Pages) != 1 || out.Text != "Go page 1" {
		t.Fatal("typed hosted PDF extraction lost result metadata")
	}
	hidden, fixturePassword := false, "go-fixture-password"
	locked := fixture
	locked.Password = &fixturePassword
	_, err = client.Extract(t.Context(), locked, documenttext.Options{MaxPages: 1, IncludePages: &hidden})
	var refused *ServiceError
	if !errors.As(err, &refused) || refused.Status != 402 || refused.Key != "broker.error.budgetExceeded" || strings.Contains(err.Error(), "go-private-provider-body") {
		t.Fatal("hosted PDF failure did not preserve a safe stable status and key")
	}
	_, err = client.Extract(t.Context(), fixture, documenttext.Options{})
	if !errors.As(err, &refused) || refused.Status != http.StatusBadGateway {
		t.Fatal("unexpected page numbering was accepted")
	}
	_, err = client.Extract(t.Context(), documenttext.Input{Data: make([]byte, MaxPDFBytes+1)}, documenttext.Options{})
	if !errors.As(err, &refused) || refused.Status != http.StatusRequestEntityTooLarge || calls.Load() != 3 {
		t.Fatal("oversized document was sent to hosted services")
	}
}
