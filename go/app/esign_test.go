package app

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/esign/hellosign"
	"github.com/molecule-dev/molecule/go/core/esign"
)

func TestApplicationBondsESign(t *testing.T) {
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, password, valid := r.BasicAuth()
		if r.Method != http.MethodGet || r.URL.Path != "/signature_request/go-scoped-signature" || !valid || user != "go-app-esign" || password != "" {
			t.Error("application sent an unexpected signature request")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"signature_request":{"signature_request_id":"go-scoped-signature","is_complete":true}}`)
	}))
	defer endpoint.Close()
	provider, err := hellosign.New(hellosign.Config{APIKey: "go-app-esign", BaseURL: endpoint.URL})
	if err != nil {
		t.Fatal(err)
	}
	for _, candidate := range []esign.Provider{nil, provider} {
		pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-esign-app.sqlite"))
		if err != nil {
			t.Fatal(err)
		}
		fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser}, ESign: candidate})
		active, err := esign.GetProvider(fixture.runtime.Registry())
		if candidate == nil {
			if !errors.Is(err, esign.ErrUnbonded) || active != nil {
				t.Fatal("unconfigured application resolved an e-signature provider")
			}
			continue
		}
		if err != nil || active != candidate {
			t.Fatal("configured e-signature provider did not resolve in the application registry")
		}
		envelope, err := active.GetSignatureRequest(t.Context(), "go-scoped-signature")
		if err != nil || envelope.ID != "go-scoped-signature" || envelope.Status != esign.Signed {
			t.Fatal("application could not read the expected fixture signature state")
		}
	}
}
