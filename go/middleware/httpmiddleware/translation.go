package httpmiddleware

import (
	"net/http"

	"golang.org/x/text/language"

	"github.com/molecule-dev/molecule/go/core/i18n"
)

type translatedResponse struct {
	http.ResponseWriter
	provider i18n.Provider
	locales  []string
}

func (w translatedResponse) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w translatedResponse) translate(key, fallback string, params map[string]any) string {
	return i18n.Translate(w.provider, key, params, i18n.Options{Languages: w.locales, Fallback: fallback})
}

// TranslateErrors chooses the request locale for errors written by WriteError.
func TranslateErrors(provider i18n.Provider) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var locales []string
			raw := r.Header.Get("Accept-Language")
			if raw != "" && len(raw) <= 1024 {
				tags, _, err := language.ParseAcceptLanguage(raw)
				if err == nil {
					locales = make([]string, len(tags))
					for i, tag := range tags {
						locales[i] = tag.String()
					}
				}
			}
			w.Header().Add("Vary", "Accept-Language")
			next.ServeHTTP(translatedResponse{w, provider, locales}, r)
		})
	}
}
