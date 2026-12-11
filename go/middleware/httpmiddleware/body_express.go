package httpmiddleware

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"strings"
	stdunicode "unicode"

	"github.com/andybalholm/brotli"
	htmlcharset "golang.org/x/net/html/charset"
	"golang.org/x/text/encoding/charmap"
	"golang.org/x/text/encoding/unicode"
	"golang.org/x/text/encoding/unicode/utf32"
)

type ExpressJSONOptions struct {
	MaxBytes   int64
	Strict     *bool
	Inflate    *bool
	Types      []string
	Match      func(*http.Request) bool
	CaptureRaw bool
	Verify     func(*http.Request, []byte, string) error
	// OnError lets an embedding server use its own response for parser failures.
	OnError func(http.ResponseWriter, *http.Request, int)
}

var errJSONEncoding = errors.New("express body parser: unsupported request encoding")

// NewExpressJSONParser applies Express JSON media, encoding, verification, and size options.
func NewExpressJSONParser(options ExpressJSONOptions) (func(http.Handler) http.Handler, error) {
	limit := options.MaxBytes
	if limit == 0 {
		limit = 100 << 10
	}
	if limit < 0 || limit > 1<<53-1 {
		return nil, errors.New("express body parser: invalid byte limit")
	}
	if options.Match != nil && options.Types != nil {
		return nil, errors.New("express body parser: select a media list or a request matcher")
	}
	strict := options.Strict == nil || *options.Strict
	inflation := options.Inflate == nil || *options.Inflate
	mediaTypes := slices.Clone(options.Types)
	if mediaTypes == nil {
		mediaTypes = []string{"application/json"}
	}
	writeError := options.OnError
	if writeError == nil {
		writeError = func(w http.ResponseWriter, r *http.Request, _ int) { writeMiddlewareInternalError(w, r) }
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if _, exists := r.Context().Value(bodyContextKey{}).(Body); exists {
				next.ServeHTTP(w, r)
				return
			}
			media, params, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if r.Body == nil || r.Body == http.NoBody {
				next.ServeHTTP(w, r)
				return
			}
			matched := matchesMediaType(mediaTypes, media)
			if options.Match != nil {
				matched = options.Match(r)
			}
			if !matched {
				next.ServeHTTP(w, r)
				return
			}
			charset := strings.ToLower(params["charset"])
			if charset == "" {
				charset = "utf-8"
			}
			data, err := readExpressJSON(w, r, limit, inflation)
			if err != nil {
				status := http.StatusBadRequest
				var oversized *http.MaxBytesError
				switch {
				case errors.As(err, &oversized):
					status = http.StatusRequestEntityTooLarge
				case errors.Is(err, errJSONEncoding):
					status = http.StatusUnsupportedMediaType
				}
				writeError(w, r, status)
				return
			}
			decoder, err := expressTextDecoder(charset)
			if err != nil {
				writeError(w, r, http.StatusUnsupportedMediaType)
				return
			}
			if options.Verify != nil && options.Verify(r, bytes.Clone(data), charset) != nil {
				writeError(w, r, http.StatusForbidden)
				return
			}
			text, err := io.ReadAll(decoder(bytes.NewReader(data)))
			if err != nil {
				writeError(w, r, http.StatusBadRequest)
				return
			}
			value, err := decodeJSONBody(text, strict)
			if err != nil {
				writeError(w, r, http.StatusBadRequest)
				return
			}
			body := Body{Value: value}
			if options.CaptureRaw && len(data) > 0 {
				body.Raw = data
			}
			next.ServeHTTP(w, withBody(r, body))
		})
	}, nil
}

func readExpressJSON(w http.ResponseWriter, r *http.Request, limit int64, inflation bool) ([]byte, error) {
	encoding := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Encoding")))
	if encoding == "" || encoding == "identity" {
		return readRequest(w, r, limit)
	}
	if !inflation {
		return nil, errJSONEncoding
	}
	data, err := readRequest(w, r, limit+(64<<10))
	if err != nil {
		return nil, err
	}
	input := bytes.NewReader(data)
	var reader io.ReadCloser
	switch encoding {
	case "gzip":
		reader, err = gzip.NewReader(input)
	case "deflate":
		reader, err = zlib.NewReader(input)
	case "br":
		reader = io.NopCloser(brotli.NewReader(input))
	default:
		return nil, errJSONEncoding
	}
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	inflated, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if int64(len(inflated)) > limit {
		return nil, &http.MaxBytesError{Limit: limit}
	}
	return inflated, err
}

func expressTextDecoder(charset string) (func(io.Reader) io.Reader, error) {
	switch charset {
	case "utf-8":
		return unicode.UTF8BOM.NewDecoder().Reader, nil
	case "utf-16", "utf-16le":
		return unicode.UTF16(unicode.LittleEndian, unicode.UseBOM).NewDecoder().Reader, nil
	case "utf-16be":
		return unicode.UTF16(unicode.BigEndian, unicode.UseBOM).NewDecoder().Reader, nil
	case "utf-32", "utf-32le":
		return utf32.UTF32(utf32.LittleEndian, utf32.UseBOM).NewDecoder().Reader, nil
	case "utf-32be":
		return utf32.UTF32(utf32.BigEndian, utf32.UseBOM).NewDecoder().Reader, nil
	default:
		return nil, errors.New("express body parser: unsupported JSON charset")
	}
}

// IsURLEncoded reports whether the content type selects the URL-encoded form parser.
func IsURLEncoded(contentType string) bool {
	typeName, _, parameters := strings.Cut(contentType, ";")
	if parameters {
		typeName = strings.TrimRightFunc(typeName, stdunicode.IsSpace)
	}
	return strings.EqualFold(typeName, "application/x-www-form-urlencoded")
}

// IsMultipartBody reports whether a route-specific parser should read the body.
func IsMultipartBody(contentType string) bool {
	const prefix = "multipart/"
	return len(contentType) >= len(prefix) && strings.EqualFold(contentType[:len(prefix)], prefix)
}

// ExpressBodyParser parses the default JSON and form bodies and leaves uploads available to routes.
func ExpressBodyParser(next http.Handler) http.Handler {
	parser, _ := NewExpressJSONParser(ExpressJSONOptions{MaxBytes: 2 << 20, CaptureRaw: true})
	parsedHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if parsed, exists := r.Context().Value(bodyContextKey{}).(Body); !exists || parsed.Value == nil {
			r = withBody(r, Body{Value: map[string]any{}, Raw: parsed.Raw})
		}
		next.ServeHTTP(w, r)
	})
	jsonHandler := parser(parsedHandler)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		contentType := r.Header.Get("Content-Type")
		if IsMultipartBody(contentType) {
			parsedHandler.ServeHTTP(w, r)
			return
		}
		if !IsURLEncoded(contentType) {
			jsonHandler.ServeHTTP(w, r)
			return
		}
		_, params, err := mime.ParseMediaType(contentType)
		if err != nil {
			bodyError(w, r, err)
			return
		}
		decode, err := expressFormDecoder(params["charset"])
		if err != nil {
			bodyError(w, r, err)
			return
		}
		const formLimit = 2 << 20
		data, err := readRequest(w, r, 3*formLimit)
		if err != nil {
			bodyError(w, r, err)
			return
		}
		values, err := parseExpressForm(string(data), formLimit, decode)
		if err != nil {
			bodyError(w, r, err)
			return
		}
		next.ServeHTTP(w, withBody(r, Body{Value: values}))
	})
}

func expressFormDecoder(charset string) (func(string) (string, error), error) {
	switch strings.ToLower(charset) {
	case "", "utf8", "utf-8":
		return unicode.UTF8.NewDecoder().String, nil
	case "latin1", "ascii", "us-ascii", "iso-8859-1", "iso8859-1", "iso88591", "iso_8859-1", "windows-1252", "iso_8859-1:1987", "cp1252", "x-cp1252":
		return charmap.ISO8859_1.NewDecoder().String, nil
	case "utf16le", "utf-16le", "ucs2", "ucs-2":
		return unicode.UTF16(unicode.LittleEndian, unicode.IgnoreBOM).NewDecoder().String, nil
	case "base64":
		return func(value string) (string, error) { return base64.StdEncoding.EncodeToString([]byte(value)), nil }, nil
	}
	charsetEncoding, _ := htmlcharset.Lookup(charset)
	if charsetEncoding == nil {
		return nil, errors.New("express body parser: unsupported form charset")
	}
	return charsetEncoding.NewDecoder().String, nil
}

func parseExpressForm(raw string, limit int, decode func(string) (string, error)) (map[string]any, error) {
	result := make(map[string]any)
	fields, total := 0, 0
	for field := range strings.SplitSeq(raw, "&") {
		if field == "" {
			continue
		}
		key, value, _ := strings.Cut(field, "=")
		key, keyErr := url.QueryUnescape(key)
		value, valueErr := url.QueryUnescape(value)
		if keyErr != nil || valueErr != nil {
			return nil, errors.New("express body parser: malformed form field")
		}
		if key == "" && value == "" {
			continue
		}
		fields++
		if fields > 100 || len(key) > 100 || len(value) > 1<<20 {
			return nil, &http.MaxBytesError{Limit: int64(limit)}
		}
		key, keyErr = decode(key)
		value, valueErr = decode(value)
		if keyErr != nil || valueErr != nil {
			return nil, errors.New("express body parser: malformed form charset")
		}
		total += len(key) + len(value)
		if total > limit {
			return nil, &http.MaxBytesError{Limit: int64(limit)}
		}
		var decoded any
		if json.Unmarshal([]byte(value), &decoded) != nil {
			decoded = value
		}
		result[key] = decoded
	}
	return result, nil
}
