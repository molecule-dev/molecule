package httpmiddleware

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"mime/multipart"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/uploads"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const DefaultMaxUploadFileBytes = 10 << 20
const DefaultMaxUploadFields = 20
const DefaultMaxUploadFieldBytes = 64 << 10

type UploadOptions struct {
	Field                       string
	MaxFileBytes, MaxFieldBytes int64
	MaxFiles, MaxFields         int
	ContentTypes                []string
	AllowActiveTypes            bool
	Required                    *bool
	Storage                     func(*http.Request) uploads.Provider
}

func ParsedUploads(r *http.Request, field string) []uploads.File {
	return uploads.GetUploads(r, field)
}

// DetachUpload gives ownership of this file to the route handler.
func DetachUpload(r *http.Request, id string) {
	uploads.DetachUpload(r, id)
}

// ReceiveUploads uses the application upload bond unless the route supplies a
// storage resolver. Request ownership and cleanup stay with the selected store.
func ReceiveUploads(registry *bond.Registry, options UploadOptions) (func(http.Handler) http.Handler, error) {
	for _, media := range options.ContentTypes {
		if refusal := uploads.BlockedTypeRefusal(media, options.AllowActiveTypes); refusal != nil {
			return nil, fmt.Errorf("uploads: route lists active type %s; enable AllowActiveTypes only for downloads served with SendUpload: %w", refusal.MIMEType, refusal)
		}
	}
	if options.Storage == nil {
		options.Storage = func(*http.Request) uploads.Provider {
			provider, _ := uploads.GetProvider(registry)
			return provider
		}
	}
	return NewUploadParser(options)
}

type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w *statusWriter) WriteHeader(status int) {
	if w.status == 0 && status >= 200 {
		w.status = status
	}
	w.ResponseWriter.WriteHeader(status)
}
func (w *statusWriter) Write(data []byte) (int, error) {
	if w.status == 0 {
		w.status = 200
	}
	return w.ResponseWriter.Write(data)
}

func (w *statusWriter) Flush() {
	if w.status == 0 {
		w.status = 200
	}
	_ = http.NewResponseController(w.ResponseWriter).Flush()
}

type uploadError struct {
	status       int
	key, message string
	values       map[string]any
}

var (
	badUpload     = &uploadError{400, "badRequest", "Bad request.", nil}
	largeBody     = &uploadError{413, "payloadTooLarge", "The request is too large.", nil}
	storageFailed = &uploadError{500, "uploadFailed", "Failed to store upload.", nil}
)

func (failure *uploadError) respond(w http.ResponseWriter, r *http.Request) {
	if r.Context().Err() != nil {
		return
	}
	key := failure.key
	if !strings.ContainsRune(key, '.') {
		key = "middleware.error." + key
	}
	WriteJSON(w, failure.status, ErrorBody{Error: ErrorMessage(w, key, failure.message, failure.values), ErrorKey: key})
}

func NewUploadParser(options UploadOptions) (func(http.Handler) http.Handler, error) {
	if options.MaxFileBytes == 0 {
		options.MaxFileBytes = DefaultMaxUploadFileBytes
	}
	if options.MaxFieldBytes == 0 {
		options.MaxFieldBytes = DefaultMaxUploadFieldBytes
	}
	if options.MaxFiles == 0 {
		options.MaxFiles = 1
	}
	if options.MaxFields == 0 {
		options.MaxFields = DefaultMaxUploadFields
	}
	if strings.TrimSpace(options.Field) == "" || options.Storage == nil || options.MaxFileBytes < 1 || options.MaxFieldBytes < 1 || options.MaxFiles < 1 || options.MaxFields < 1 ||
		options.MaxFileBytes > math.MaxInt64/int64(options.MaxFiles) || options.MaxFieldBytes > math.MaxInt64/int64(options.MaxFields) {
		return nil, errors.New("upload parser: field, storage and positive size limits are required")
	}
	fileBytes, fieldBytes := options.MaxFileBytes*int64(options.MaxFiles), options.MaxFieldBytes*int64(options.MaxFields)
	if fileBytes > math.MaxInt64-fieldBytes-(1<<20) {
		return nil, errors.New("upload parser: request size overflows")
	}
	limit := fileBytes + fieldBytes + (1 << 20)
	options.ContentTypes = slices.Clone(options.ContentTypes)
	required := options.Required == nil || *options.Required
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			media, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if media != "multipart/form-data" {
				failure := uploadError{415, "notMultipart", fmt.Sprintf("Send the file as multipart/form-data in the %q field.", options.Field), map[string]any{"field": options.Field}}
				failure.respond(w, r)
				return
			}
			if err != nil || params["boundary"] == "" {
				badUpload.respond(w, r)
				return
			}
			storage := options.Storage(r)
			if storage == nil {
				storageFailed.respond(w, r)
				return
			}
			if r.Body == nil {
				badUpload.respond(w, r)
				return
			}
			body := http.MaxBytesReader(w, r.Body, limit)
			defer body.Close()
			r, state := uploads.TrackRequest(r, storage)
			parsed, failure := parseParts(r.Context(), multipart.NewReader(body, params["boundary"]), options, storage, state, required)
			if failure != nil {
				_ = state.Discard(r.Context())
				failure.respond(w, r)
				return
			}
			recorder := &statusWriter{ResponseWriter: w}
			finished := false
			defer func() {
				if !finished || recorder.status >= 400 {
					_ = state.Discard(r.Context())
				}
			}()
			next.ServeHTTP(recorder, withBody(r, Body{Value: parsed}))
			finished = true
		})
	}, nil
}

// FormatByteLimit formats an upload limit in bytes, KiB or MiB for the client.
func FormatByteLimit(size int64) string {
	for _, unit := range []struct {
		bytes int64
		name  string
	}{{1 << 20, "MB"}, {1 << 10, "KB"}} {
		if size >= unit.bytes {
			return strconv.FormatFloat(math.Round(float64(size)*10/float64(unit.bytes))/10, 'f', -1, 64) + " " + unit.name
		}
	}
	return strconv.FormatInt(size, 10) + " B"
}

// AcceptsType checks an uploaded file's declared MIME type against an allowlist.
func AcceptsType(types []string, contentType string) bool {
	media, _, _ := strings.Cut(contentType, ";")
	return acceptsMedia(types, strings.ToLower(strings.TrimSpace(media)))
}

func partError(err error) *uploadError {
	var overflow *http.MaxBytesError
	if errors.As(err, &overflow) {
		return largeBody
	}
	return badUpload
}

func parseParts(ctx context.Context, reader *multipart.Reader, options UploadOptions, storage uploads.Provider, state *uploads.RequestBatch, required bool) (map[string]string, *uploadError) {
	fields := map[string]string{}
	textCount, fileCount := 0, 0
	for {
		if ctx.Err() != nil {
			return nil, badUpload
		}
		part, err := reader.NextRawPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, partError(err)
		}
		disposition, metadata, err := mime.ParseMediaType(part.Header.Get("Content-Disposition"))
		if err != nil || disposition != "form-data" || metadata["name"] == "" {
			return nil, badUpload
		}
		field := metadata["name"]
		if _, file := metadata["filename"]; file {
			if field != options.Field {
				return nil, &uploadError{400, "unexpectedFile", fmt.Sprintf("Send the file in the %q field, not %q.", options.Field, field), map[string]any{"expected": options.Field, "field": field}}
			}
			fileCount++
			if fileCount > options.MaxFiles {
				return nil, &uploadError{413, "tooManyFiles", fmt.Sprintf("Too many files. The limit is %d.", options.MaxFiles), map[string]any{"max": options.MaxFiles}}
			}
			if failure := storePart(ctx, part, field, options, storage, state); failure != nil {
				return nil, failure
			}
			continue
		}
		textCount++
		if textCount > options.MaxFields {
			return nil, largeBody
		}
		limited := &partSize{reader: part, left: options.MaxFieldBytes}
		data, err := io.ReadAll(limited)
		if errors.Is(err, uploads.ErrTooLarge) {
			return nil, largeBody
		}
		if err != nil {
			return nil, partError(err)
		}
		fields[field] = string(data)
	}
	if required && fileCount == 0 {
		return nil, &uploadError{400, "fileMissing", fmt.Sprintf("Send a file in the %q field.", options.Field), map[string]any{"field": options.Field}}
	}
	return fields, nil
}

type partSize struct {
	reader io.Reader
	left   int64
	over   bool
}

func (b *partSize) Read(buffer []byte) (int, error) {
	if b.over {
		return 0, uploads.ErrTooLarge
	}
	if len(buffer) == 0 {
		return 0, nil
	}
	if b.left == 0 {
		var extra [1]byte
		n, err := b.reader.Read(extra[:])
		if n > 0 {
			b.over = true
			return 0, uploads.ErrTooLarge
		}
		return 0, err
	}
	n, err := b.reader.Read(buffer[:min(int64(len(buffer)), b.left)])
	b.left -= int64(n)
	return n, err
}

func storePart(ctx context.Context, part *multipart.Part, field string, options UploadOptions, storage uploads.Provider, state *uploads.RequestBatch) *uploadError {
	contentType := part.Header.Get("Content-Type")
	media := "application/octet-stream"
	if contentType != "" {
		parsed, _, err := mime.ParseMediaType(contentType)
		if err != nil {
			return badUpload
		}
		media = parsed
	}
	if !AcceptsType(options.ContentTypes, media) {
		allowed := strings.Join(options.ContentTypes, ", ")
		message := "This file type is not allowed."
		if allowed != "" {
			message += " Allowed types: " + allowed + "."
		}
		return &uploadError{415, "fileTypeNotAllowed", message, map[string]any{"types": allowed}}
	}
	if refusal := uploads.BlockedTypeRefusal(media, options.AllowActiveTypes); refusal != nil {
		return &uploadError{refusal.Status, refusal.ErrorKey, refusal.Error(), map[string]any{"type": refusal.MIMEType}}
	}
	encoding := part.Header.Get("Content-Transfer-Encoding")
	if encoding == "" {
		encoding = "7bit"
	}
	limited := &partSize{reader: part, left: options.MaxFileBytes}
	file, err := storage.Upload(ctx, uploads.Input{Body: limited, Field: field, Filename: part.FileName(), Encoding: encoding,
		MIMEType: media, AllowActiveTypes: options.AllowActiveTypes})
	if file.ID != "" {
		file.Field = field
		state.Add(file)
	}
	if limited.over || errors.Is(err, uploads.ErrTooLarge) {
		size := FormatByteLimit(options.MaxFileBytes)
		return &uploadError{413, "fileTooLarge", "The file is larger than " + size + ".", map[string]any{"limit": size}}
	}
	var overflow *http.MaxBytesError
	if errors.As(err, &overflow) {
		return largeBody
	}
	if errors.Is(err, io.ErrUnexpectedEOF) {
		return badUpload
	}
	var refusal *uploads.Refusal
	if errors.As(err, &refusal) && refusal != nil && refusal.Status >= 400 && refusal.Status < 500 && refusal.ErrorKey != "" {
		return &uploadError{refusal.Status, refusal.ErrorKey, refusal.Error(), map[string]any{"type": refusal.MIMEType}}
	}
	if errors.Is(err, uploads.ErrActiveType) {
		return &uploadError{415, "uploads.error.fileTypeBlocked", "Files of type " + media + " cannot be uploaded.", map[string]any{"type": media}}
	}
	if err != nil || file.ID == "" {
		return storageFailed
	}
	drained, err := io.Copy(io.Discard, limited)
	if limited.over {
		size := FormatByteLimit(options.MaxFileBytes)
		return &uploadError{413, "fileTooLarge", "The file is larger than " + size + ".", map[string]any{"limit": size}}
	}
	if err != nil {
		return partError(err)
	}
	if drained != 0 {
		return storageFailed
	}
	return nil
}
