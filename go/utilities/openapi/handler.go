package openapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"golang.org/x/net/http/httpguts"
)

type HandlerOptions struct {
	Pretty      bool
	ContentType string
}

func Handler(doc *Document, options HandlerOptions) (http.Handler, error) {
	if doc == nil {
		return nil, errors.New("openapi: a document is required")
	}
	contentType := defaultString(options.ContentType, "application/json; charset=utf-8")
	if !httpguts.ValidHeaderFieldValue(contentType) {
		return nil, errors.New("openapi: document content type is invalid")
	}
	var body []byte
	var err error
	if options.Pretty {
		body, err = json.MarshalIndent(doc, "", "  ")
	} else {
		body, err = json.Marshal(doc)
	}
	if err != nil {
		return nil, err
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			w.WriteHeader(http.StatusMethodNotAllowed)
			_, _ = w.Write([]byte(http.StatusText(http.StatusMethodNotAllowed)))
			return
		}
		w.Header().Set("Content-Type", contentType)
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_, _ = w.Write(body)
		}
	}), nil
}
