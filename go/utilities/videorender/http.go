package videorender

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"path/filepath"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type HTTPOptions struct {
	// Owner returns the authenticated account from trusted middleware.
	Owner func(*http.Request) (string, bool)
	// Validate can restrict an authenticated account to its own media or quota.
	Validate func(context.Context, string, Timeline, Options) error
}

// Handler serves the enqueue, status, and cancel endpoints for a render queue.
func Handler(jobs *Jobs, options HTTPOptions) (http.Handler, error) {
	if jobs == nil || options.Owner == nil {
		return nil, ErrTimeline
	}
	routes := http.NewServeMux()
	enqueue := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		owner, ok := options.Owner(r)
		if !ok || owner == "" {
			errorJSON(w, http.StatusUnauthorized, "Authentication required")
			return
		}
		timeline, renderOpts, err := parseVideoRequest(w, r)
		if err != nil {
			errorJSON(w, http.StatusBadRequest, err.Error())
			return
		}
		if options.Validate != nil {
			renderer := jobs.renderer
			if err := renderer.checkSources(timeline, renderOpts); err != nil {
				errorJSON(w, http.StatusBadRequest, err.Error())
				return
			}
			for i := range timeline.Tracks {
				for j := range timeline.Tracks[i].Clips {
					clip := &timeline.Tracks[i].Clips[j]
					if filepath.IsAbs(clip.Source) {
						clip.Source = filepath.Clean(clip.Source)
					} else {
						clip.Source = filepath.Join(renderer.config.MediaRoot, clip.Source)
					}
				}
			}
			if err := options.Validate(r.Context(), owner, timeline, renderOpts); err != nil {
				errorJSON(w, http.StatusBadRequest, err.Error())
				return
			}
		}
		job, err := jobs.Enqueue(r.Context(), owner, timeline, renderOpts)
		if err != nil {
			errorJSON(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusAccepted, job)
	}
	routes.HandleFunc("POST /render/video", enqueue)
	routes.HandleFunc("POST /render", enqueue)
	statusHandler := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		owner, ok := options.Owner(r)
		if !ok || owner == "" {
			errorJSON(w, http.StatusUnauthorized, "Authentication required")
			return
		}
		id := r.PathValue("id")
		if id == "" {
			errorJSON(w, http.StatusBadRequest, "Missing :id path parameter")
			return
		}
		status, found := jobs.Status(owner, id)
		if !found {
			writeJSON(w, http.StatusNotFound, status)
			return
		}
		writeJSON(w, http.StatusOK, status)
	}
	routes.HandleFunc("GET /render/jobs", statusHandler)
	routes.HandleFunc("GET /render/jobs/{id}", statusHandler)
	cancel := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		owner, ok := options.Owner(r)
		if !ok || owner == "" {
			errorJSON(w, http.StatusUnauthorized, "Authentication required")
			return
		}
		id := r.PathValue("id")
		if id == "" {
			errorJSON(w, http.StatusBadRequest, "Missing :id path parameter")
			return
		}
		status, found := jobs.Cancel(owner, id)
		if !found {
			writeJSON(w, http.StatusNotFound, status)
			return
		}
		writeJSON(w, http.StatusOK, status)
	}
	routes.HandleFunc("DELETE /render/jobs", cancel)
	routes.HandleFunc("DELETE /render/jobs/{id}", cancel)
	routes.HandleFunc("POST /render/jobs/{id}/cancel", cancel)
	return routes, nil
}

func parseVideoRequest(w http.ResponseWriter, r *http.Request) (Timeline, Options, error) {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	var envelope map[string]json.RawMessage
	if decoder.Decode(&envelope) != nil || envelope == nil || decoder.Decode(new(json.RawMessage)) != io.EOF {
		return Timeline{}, Options{}, errors.New("Request body must be a JSON object")
	}
	rawTimeline := envelope["timeline"]
	if len(rawTimeline) == 0 || validation.JSONType(rawTimeline) == "null" {
		rawTimeline = envelope["video"]
	}
	if validation.JSONType(rawTimeline) != "object" {
		return Timeline{}, Options{}, errors.New("Request body must contain `timeline`")
	}
	opts := Options{Format: MP4}
	if rawOpts, exists := envelope["options"]; exists && validation.JSONType(rawOpts) != "null" {
		if validation.JSONType(rawOpts) != "object" {
			return Timeline{}, Options{}, errors.New("`options` must be an object")
		}
		var optFields map[string]json.RawMessage
		if json.Unmarshal(rawOpts, &optFields) != nil {
			return Timeline{}, Options{}, errors.New("`options` must be an object")
		}
		if fmtRaw, hasFormat := optFields["format"]; hasFormat {
			var format Format
			if validation.JSONType(fmtRaw) != "string" || json.Unmarshal(fmtRaw, &format) != nil || (format != MP4 && format != WebM) {
				return Timeline{}, Options{}, errors.New("options.format must be one of: mp4, webm")
			}
		}
		if codecRaw, hasCodec := optFields["codec"]; hasCodec {
			var codec string
			if validation.JSONType(codecRaw) != "string" || json.Unmarshal(codecRaw, &codec) != nil ||
				(codec != "libx264" && codec != "libx265" && codec != "libvpx" && codec != "libvpx-vp9" && codec != "libaom-av1") {
				return Timeline{}, Options{}, errors.New("options.codec must be one of: libx264, libx265, libvpx, libvpx-vp9, libaom-av1")
			}
		}
		if json.Unmarshal(rawOpts, &opts) != nil {
			return Timeline{}, Options{}, ErrTimeline
		}
		if opts.Format == "" {
			opts.Format = MP4
		}
	}
	var timeline Timeline
	if json.Unmarshal(rawTimeline, &timeline) != nil {
		return Timeline{}, Options{}, ErrTimeline
	}
	return timeline, opts, nil
}

func errorJSON(w http.ResponseWriter, code int, message string) {
	writeJSON(w, code, map[string]string{"error": message})
}

func writeJSON(w http.ResponseWriter, code int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(payload)
}
