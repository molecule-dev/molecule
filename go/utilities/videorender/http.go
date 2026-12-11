package videorender

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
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
		owner, ok := options.Owner(r)
		if !ok || owner == "" {
			errorJSON(w, http.StatusUnauthorized, "Authentication required")
			return
		}
		var request *struct {
			Timeline *Timeline `json:"timeline"`
			Video    *Timeline `json:"video"`
			Options  Options   `json:"options"`
		}
		body := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
		if err := body.Decode(&request); err != nil || request == nil || body.Decode(new(json.RawMessage)) != io.EOF {
			errorJSON(w, http.StatusBadRequest, "Request body must be a JSON object")
			return
		}
		if request.Timeline == nil {
			request.Timeline = request.Video
		}
		if request.Timeline == nil {
			errorJSON(w, http.StatusBadRequest, "Request body must contain `timeline`")
			return
		}
		if options.Validate != nil {
			renderer := jobs.renderer
			if err := renderer.checkSources(*request.Timeline, request.Options); err != nil {
				errorJSON(w, http.StatusBadRequest, err.Error())
				return
			}
			for i := range request.Timeline.Tracks {
				for j := range request.Timeline.Tracks[i].Clips {
					clip := &request.Timeline.Tracks[i].Clips[j]
					if filepath.IsAbs(clip.Source) {
						clip.Source = filepath.Clean(clip.Source)
					} else {
						clip.Source = filepath.Join(renderer.config.MediaRoot, clip.Source)
					}
				}
			}
			if err := options.Validate(r.Context(), owner, *request.Timeline, request.Options); err != nil {
				errorJSON(w, http.StatusBadRequest, err.Error())
				return
			}
		}
		job, err := jobs.Enqueue(r.Context(), owner, *request.Timeline, request.Options)
		if err != nil {
			errorJSON(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusAccepted, job)
	}
	routes.HandleFunc("POST /render/video", enqueue)
	routes.HandleFunc("POST /render", enqueue)
	routes.HandleFunc("GET /render/jobs/{id}", func(w http.ResponseWriter, r *http.Request) {
		owner, ok := options.Owner(r)
		if !ok || owner == "" {
			errorJSON(w, http.StatusUnauthorized, "Authentication required")
			return
		}
		status, found := jobs.Status(owner, r.PathValue("id"))
		if !found {
			writeJSON(w, http.StatusNotFound, status)
			return
		}
		writeJSON(w, http.StatusOK, status)
	})
	cancel := func(w http.ResponseWriter, r *http.Request) {
		owner, ok := options.Owner(r)
		if !ok || owner == "" {
			errorJSON(w, http.StatusUnauthorized, "Authentication required")
			return
		}
		status, found := jobs.Cancel(owner, r.PathValue("id"))
		if !found {
			writeJSON(w, http.StatusNotFound, status)
			return
		}
		writeJSON(w, http.StatusOK, status)
	}
	routes.HandleFunc("DELETE /render/jobs/{id}", cancel)
	routes.HandleFunc("POST /render/jobs/{id}/cancel", cancel)
	return routes, nil
}

func errorJSON(w http.ResponseWriter, code int, message string) {
	writeJSON(w, code, map[string]string{"error": message})
}

func writeJSON(w http.ResponseWriter, code int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(payload)
}
