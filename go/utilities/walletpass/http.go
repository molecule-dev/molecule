package walletpass

import (
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

type AppleOptions struct {
	Pass         ApplePass
	Certificates AppleCertificates
	Assets       map[string][]byte
}

type AppleHandlerOptions struct {
	// Resolve authorizes the request and loads application-owned signing material.
	Resolve  func(*http.Request, string) (*AppleOptions, error)
	FileName func(string) string
}

type GoogleHandlerOptions struct {
	// Resolve authorizes the request and loads application-owned signing material.
	Resolve       func(*http.Request, string) (*GoogleOptions, error)
	SaveURLPrefix string
}

func passID(r *http.Request) string {
	id := r.PathValue("passId")
	if routeID := chi.URLParam(r, "passId"); routeID != "" {
		id = routeID
		// Chi matches RawPath when it is present and leaves those values escaped.
		if r.URL.RawPath != "" {
			id = unescapePassID(id)
		}
	} else if r.URL.RawPath != "" && strings.HasSuffix(r.URL.RawPath, "/"+id) {
		// A custom router may pass through the final escaped segment verbatim.
		id = unescapePassID(id)
	}
	if strings.ContainsAny(id, "\x00\r\n") || len(id) > 1024 {
		return ""
	}
	return id
}

func unescapePassID(id string) string {
	if decoded, err := url.PathUnescape(id); err == nil {
		return decoded
	}
	return id
}

func appleFilename(options AppleHandlerOptions, id string) string {
	name := strings.NewReplacer("/", "_", "\\", "_", "\"", "_").Replace(id) + ".pkpass"
	if options.FileName != nil {
		proposed := options.FileName(id)
		if proposed != "" && len(proposed) < 1024 && !strings.ContainsAny(proposed, "\r\n\x00/\\") {
			name = proposed
		}
	}
	return mime.FormatMediaType("attachment", map[string]string{"filename": name})
}

func walletError(w http.ResponseWriter, status int, detail string) {
	httpmiddleware.WriteJSON(w, status, map[string]string{"error": detail})
}

func NewAppleHandler(options AppleHandlerOptions) (http.HandlerFunc, error) {
	if options.Resolve == nil {
		return nil, ErrInput
	}
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		id := passID(r)
		if id == "" {
			walletError(w, http.StatusBadRequest, "Missing path parameter `:passId`.")
			return
		}
		pass, err := options.Resolve(r, id)
		if err != nil {
			walletError(w, http.StatusInternalServerError, "Could not create the pass.")
			return
		}
		if pass == nil {
			walletError(w, http.StatusNotFound, "Pass not found.")
			return
		}
		data, err := CreateApplePass(pass.Pass, pass.Certificates, pass.Assets)
		if err != nil {
			walletError(w, http.StatusInternalServerError, "Could not create the pass.")
			return
		}
		w.Header().Set("Content-Type", AppleContentType)
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		w.Header().Set("Content-Disposition", appleFilename(options, id))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
	}, nil
}

func NewGoogleHandler(options GoogleHandlerOptions) (http.HandlerFunc, error) {
	if options.Resolve == nil {
		return nil, ErrInput
	}
	prefix := options.SaveURLPrefix
	if prefix == "" {
		prefix = DefaultGoogleSaveURL
	}
	parsed, err := url.Parse(prefix)
	if err != nil || !httpsURL(prefix) || parsed.RawQuery != "" || parsed.ForceQuery || !strings.HasSuffix(parsed.Path, "/") {
		return nil, ErrInput
	}
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		id := passID(r)
		if id == "" {
			walletError(w, http.StatusBadRequest, "Missing path parameter `:passId`.")
			return
		}
		pass, err := options.Resolve(r, id)
		if err != nil {
			walletError(w, http.StatusInternalServerError, "Could not create the pass.")
			return
		}
		if pass == nil {
			walletError(w, http.StatusNotFound, "Pass not found.")
			return
		}
		token, err := CreateGoogleWalletJWT(*pass)
		if err != nil {
			walletError(w, http.StatusInternalServerError, "Could not create the pass.")
			return
		}
		http.Redirect(w, r, prefix+token, http.StatusFound)
	}, nil
}
