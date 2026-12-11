package qrcode

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
)

// HandlerOptions controls the reusable net/http QR endpoint.
type HandlerOptions struct {
	Value       func(*http.Request) string
	Validate    func(*http.Request, string) error
	MaxSize     int
	DefaultSize int
	Format      Format
}

// Handler reads the value path parameter by default and writes an image response.
func Handler(config HandlerOptions) http.HandlerFunc {
	if config.Value == nil {
		config.Value = func(r *http.Request) string { return r.PathValue("value") }
	}
	if config.MaxSize <= 0 {
		config.MaxSize = 1024
	}
	config.MaxSize = min(config.MaxSize, maxSize)
	if config.DefaultSize <= 0 {
		config.DefaultSize = 200
	}
	config.DefaultSize = min(config.DefaultSize, config.MaxSize)
	if config.Format == "" {
		config.Format = PNG
	}
	return func(w http.ResponseWriter, r *http.Request) {
		value := config.Value(r)
		if value == "" {
			badRequest(w, "Missing path parameter `:value`.")
			return
		}
		if config.Validate != nil {
			if err := config.Validate(r, value); err != nil {
				badRequest(w, err.Error())
				return
			}
		}
		query := r.URL.Query()
		options := Options{Format: config.Format, Size: config.DefaultSize, ErrorCorrection: Correction(query.Get("errorCorrection")),
			Foreground: query.Get("fgColor"), Background: query.Get("bgColor")}
		if query.Has("format") {
			options.Format = Format(query.Get("format"))
			if options.Format == "" {
				badRequest(w, "format must be one of: svg, png, dataUrl")
				return
			}
		}
		if query.Has("size") {
			size, err := strconv.Atoi(query.Get("size"))
			if err != nil || size <= 0 {
				badRequest(w, "size must be a positive number")
				return
			}
			if size > config.MaxSize {
				badRequest(w, fmt.Sprintf("size must be ≤ %d", config.MaxSize))
				return
			}
			options.Size = size
		}
		if query.Has("margin") {
			margin, err := strconv.Atoi(query.Get("margin"))
			if err != nil || margin < 0 {
				badRequest(w, "margin must be a non-negative number")
				return
			}
			options.Margin = &margin
		}
		result, err := Generate(value, options)
		if err != nil {
			badRequest(w, err.Error())
			return
		}
		w.Header().Set("Content-Type", result.ContentType)
		if options.Format == PNG {
			w.Header().Set("Content-Length", strconv.Itoa(len(result.Data)))
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(result.Data)
	}
}

func badRequest(w http.ResponseWriter, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusBadRequest)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": message})
}
