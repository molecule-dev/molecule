package animationrenderer

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

type HTTPOptions struct {
	// Owner returns a trusted authenticated caller ID. Empty IDs deny access.
	Owner    func(*http.Request) string
	Validate func(context.Context, Document, Options) error
}

// NewHTTPHandler serves asynchronous rendering. Each caller can only inspect or cancel its own jobs.
func NewHTTPHandler(queue *Queue, options HTTPOptions) (http.Handler, error) {
	if queue == nil || options.Owner == nil {
		return nil, ErrDocument
	}
	mux := http.NewServeMux()
	require := func(next func(http.ResponseWriter, *http.Request, string)) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			owner := options.Owner(r)
			if owner == "" {
				writeAnimationJSON(w, http.StatusUnauthorized, errorBody{"Unauthorized"})
				return
			}
			next(w, r, owner)
		}
	}
	mux.HandleFunc("POST /animation/render", require(func(w http.ResponseWriter, r *http.Request, owner string) {
		var body json.RawMessage
		input := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxDocumentBytes))
		if input.Decode(&body) != nil || !errors.Is(input.Decode(new(any)), io.EOF) {
			writeAnimationJSON(w, http.StatusBadRequest, errorBody{"Request body must be a JSON object"})
			return
		}
		doc, render, id, message := parseRenderRequest(body)
		if message != "" {
			writeAnimationJSON(w, http.StatusBadRequest, errorBody{message})
			return
		}
		if options.Validate != nil && options.Validate(r.Context(), doc, render) != nil {
			writeAnimationJSON(w, http.StatusBadRequest, errorBody{"Validation failed"})
			return
		}
		job, err := queue.submit(owner, id, doc, render)
		switch {
		case errors.Is(err, ErrQueueFull):
			writeAnimationJSON(w, http.StatusServiceUnavailable, errorBody{ErrQueueFull.Error()})
		case err != nil:
			writeAnimationJSON(w, http.StatusBadRequest, errorBody{err.Error()})
		default:
			started := job.initial
			writeAnimationJSON(w, http.StatusAccepted, struct {
				ID          string    `json:"id"`
				Status      JobStatus `json:"status"`
				Format      Format    `json:"format"`
				TotalFrames int       `json:"totalFrames"`
			}{started.ID, started.Status, started.Format, started.TotalFrames})
		}
	}))
	for _, method := range []string{http.MethodGet, http.MethodDelete} {
		handler := require(func(w http.ResponseWriter, r *http.Request, owner string) {
			queue.serveJob(w, r, owner)
		})
		mux.HandleFunc(method+" /animation/render", handler)
		mux.HandleFunc(method+" /animation/render/{id}", handler)
	}
	return mux, nil
}

func parseRenderRequest(body json.RawMessage) (Document, Options, string, string) {
	var envelope map[string]json.RawMessage
	if resourcewire.JSONType(body) != "object" || json.Unmarshal(body, &envelope) != nil {
		return Document{}, Options{}, "", "Request body must be a JSON object"
	}
	docRaw := envelope["doc"]
	if kind := resourcewire.JSONType(docRaw); kind == "undefined" || kind == "null" {
		docRaw = envelope["document"]
	}
	var fields map[string]json.RawMessage
	if resourcewire.JSONType(docRaw) != "object" || json.Unmarshal(docRaw, &fields) != nil {
		return Document{}, Options{}, "", "Request body must contain `doc` (the animation document)"
	}
	if resourcewire.JSONType(fields["layers"]) != "array" {
		return Document{}, Options{}, "", "doc.layers must be an array"
	}
	if resourcewire.JSONType(fields["width"]) != "number" || resourcewire.JSONType(fields["height"]) != "number" {
		return Document{}, Options{}, "", "doc.width and doc.height must be numbers"
	}
	var duration float64
	if json.Unmarshal(fields["duration"], &duration) != nil || duration <= 0 {
		return Document{}, Options{}, "", "doc.duration must be a positive number"
	}
	var doc Document
	if err := json.Unmarshal(docRaw, &doc); err != nil {
		return Document{}, Options{}, "", "doc has invalid dimensions, duration, fps or background"
	}
	var rawOptions map[string]json.RawMessage
	var options struct {
		Options
		ID string `json:"jobId"`
	}
	if raw := envelope["options"]; resourcewire.JSONType(raw) == "object" {
		_ = json.Unmarshal(raw, &rawOptions)
		if value, exists := rawOptions["format"]; exists {
			var format Format
			if json.Unmarshal(value, &format) != nil || format != Lottie && format != MP4 && format != GIF {
				return Document{}, Options{}, "", "options.format must be one of: lottie, mp4, gif"
			}
		}
		if json.Unmarshal(raw, &options) != nil {
			return Document{}, Options{}, "", "options has an invalid resolution, fps or jobId"
		}
	}
	return doc, options.Options, options.ID, ""
}

func (q *Queue) serveJob(w http.ResponseWriter, r *http.Request, owner string) {
	id := r.PathValue("id")
	if id == "" {
		writeAnimationJSON(w, http.StatusBadRequest, errorBody{"Missing job id"})
		return
	}
	q.mu.Lock()
	job := q.jobs[jobKey{owner, id}]
	if job == nil {
		q.mu.Unlock()
		writeAnimationJSON(w, http.StatusNotFound, errorBody{"Job not found"})
		return
	}
	cancel := r.Method == http.MethodDelete
	cancelled := cancel && q.cancelJob(job)
	snapshot := job.snapshot
	result := job.result
	q.mu.Unlock()
	switch {
	case !cancel:
		if download := r.URL.Query()["download"]; len(download) == 1 && download[0] == "1" && snapshot.Status == Complete {
			w.Header().Set("Content-Type", result.ContentType)
			w.Header().Set("Content-Length", strconv.Itoa(len(result.Buffer)))
			w.Header().Set("Content-Disposition", "attachment; filename="+strconv.Quote(id+"."+result.Extension))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(result.Buffer)
			return
		}
		writeAnimationJSON(w, http.StatusOK, snapshot)
	case cancelled:
		writeAnimationJSON(w, http.StatusOK, struct {
			ID     string    `json:"id"`
			Status JobStatus `json:"status"`
		}{id, Cancelled})
	default:
		writeAnimationJSON(w, http.StatusConflict, errorBody{"Job already finished"})
	}
}

type errorBody struct {
	Error string `json:"error"`
}

func writeAnimationJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
