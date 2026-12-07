package httpmiddleware_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/bonds/i18n/simple"
	"github.com/molecule-dev/molecule/go/bonds/logger/console"
	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

func TestLocalizedErrorsAndRequestLogging(t *testing.T) {
	provider := simple.New("en")
	provider.Add("en", map[string]string{"app.error": "Operation failed", "app.greeting": "Hello {{ name }}"})
	provider.Add("fr", map[string]string{"app.error": "L’opération a échoué"})
	if got := i18n.Translate(provider, "app.greeting", map[string]any{"name": "Go"}, i18n.Options{Languages: []string{"de"}}); got != "Hello Go" {
		t.Fatal("translation fallback or interpolation failed")
	}
	var output bytes.Buffer
	transport := console.New(&output, logger.Info, true)
	router := chi.NewRouter()
	router.Use(httpmiddleware.TranslateErrors(provider))
	router.Use(httpmiddleware.RequestLog(transport))
	router.Post("/records/{id}", func(w http.ResponseWriter, _ *http.Request) {
		httpmiddleware.WriteError(w, 400, "app.error", "fallback message")
	})
	r := httptest.NewRequest("POST", "/records/go-private-id?access_token=go-private-query", strings.NewReader("go-private-body"))
	r.Header.Set("Accept-Language", "de;q=0.1, fr-CA;q=0.9")
	r.Header.Set("Authorization", "Bearer go-private-token")
	w := httptest.NewRecorder()
	router.ServeHTTP(w, r)
	var response httpmiddleware.ErrorBody
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil || w.Code != 400 ||
		response.ErrorKey != "app.error" || response.Error != "L’opération a échoué" {
		t.Fatal("localized response did not preserve the error key")
	}
	if strings.Contains(output.String(), "go-private") || !strings.Contains(output.String(), `"route":"/records/{id}"`) {
		t.Fatal("logger emitted input values or omitted the safe route pattern")
	}
}
