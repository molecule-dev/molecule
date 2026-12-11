package audiorender

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"time"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// RouteOptions supplies trusted caller identity and optional application validation.
type RouteOptions struct {
	Authorize func(*http.Request) (ownerID string, allowed bool)
	Validate  func(context.Context, Session, Options) error
}

// NewHTTP mounts enqueue, status, and cancellation routes for the app's job manager.
func NewHTTP(jobs *Jobs, options RouteOptions) (http.Handler, error) {
	if jobs == nil || options.Authorize == nil {
		return nil, errors.New("audio render: route authorization and a job manager are required")
	}
	routes := audioRoutes{jobs: jobs, options: options}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /render/audio", routes.protect(routes.enqueue))
	mux.HandleFunc("GET /render/jobs", routes.protect(routes.status))
	mux.HandleFunc("GET /render/jobs/{id}", routes.protect(routes.status))
	mux.HandleFunc("DELETE /render/jobs", routes.protect(routes.cancel))
	mux.HandleFunc("DELETE /render/jobs/{id}", routes.protect(routes.cancel))
	return mux, nil
}

type audioRoutes struct {
	jobs    *Jobs
	options RouteOptions
}

func (routes audioRoutes) protect(next func(http.ResponseWriter, *http.Request, string)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		owner, allowed := routes.options.Authorize(r)
		if !allowed || owner == "" {
			writeRouteError(w, http.StatusUnauthorized, "Unauthorized")
			return
		}
		next(w, r, owner)
	}
}

func (routes audioRoutes) enqueue(w http.ResponseWriter, r *http.Request, owner string) {
	session, render, err := parseAudioRequest(w, r)
	if err != nil {
		writeRouteError(w, http.StatusBadRequest, err.Error())
		return
	}
	for i := range session.Channels {
		for j := range session.Channels[i].Clips {
			clip := &session.Channels[i].Clips[j]
			path, _, err := routes.jobs.renderer.source(clip.AudioURL)
			if err != nil {
				writeRouteError(w, http.StatusBadRequest, err.Error())
				return
			}
			clip.AudioURL = path
		}
	}
	if routes.options.Validate != nil {
		if err := routes.options.Validate(r.Context(), session, render); err != nil {
			writeRouteError(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	job, err := routes.jobs.enqueue(r.Context(), session, render, owner)
	if errors.Is(err, ErrJobCapacity) {
		w.Header().Set("Retry-After", "1")
		writeRouteError(w, http.StatusTooManyRequests, err.Error())
		return
	}
	if err != nil {
		writeRouteError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeAudioResponse(w, http.StatusAccepted, jobResponse(job))
}

func (routes audioRoutes) status(w http.ResponseWriter, r *http.Request, owner string) {
	id := r.PathValue("id")
	if id == "" {
		writeRouteError(w, http.StatusBadRequest, "Missing :id parameter")
		return
	}
	job, found := routes.jobs.status(id, owner)
	if !found {
		writeRouteError(w, http.StatusNotFound, "Job not found")
		return
	}
	writeAudioResponse(w, http.StatusOK, jobResponse(job))
}

func (routes audioRoutes) cancel(w http.ResponseWriter, r *http.Request, owner string) {
	id := r.PathValue("id")
	if id == "" {
		writeRouteError(w, http.StatusBadRequest, "Missing :id parameter")
		return
	}
	cancelled := routes.jobs.cancel(id, owner)
	job, found := routes.jobs.status(id, owner)
	switch {
	case !found:
		writeRouteError(w, http.StatusNotFound, "Job not found")
	case !cancelled:
		writeRouteError(w, http.StatusConflict, "Job already "+string(job.Status))
	default:
		writeAudioResponse(w, http.StatusOK, jobResponse(job))
	}
}

func parseAudioRequest(w http.ResponseWriter, r *http.Request) (Session, Options, error) {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	var parts map[string]json.RawMessage
	if decoder.Decode(&parts) != nil || parts == nil || decoder.Decode(new(json.RawMessage)) != io.EOF {
		return Session{}, Options{}, errors.New("Request body must be a JSON object")
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(parts["session"], &fields) != nil || fields == nil {
		return Session{}, Options{}, errors.New("Request body must include `session` (an AudioSession object)")
	}
	var channels []json.RawMessage
	if json.Unmarshal(fields["channels"], &channels) != nil || channels == nil {
		return Session{}, Options{}, errors.New("session.channels must be an array")
	}
	options, err := parseAudioOptions(parts["options"])
	if err != nil {
		return Session{}, Options{}, err
	}
	var session Session
	if validation.JSONType(fields["duration"]) != "number" ||
		len(fields["masterVolume"]) != 0 && validation.JSONType(fields["masterVolume"]) != "number" ||
		!validAudioChannels(channels) ||
		json.Unmarshal(parts["session"], &session) != nil {
		return Session{}, Options{}, errors.New("session has an invalid duration, masterVolume, channel or clip")
	}
	resolved, err := normalize(options)
	return session, resolved, err
}

func validAudioChannels(rawChannels []json.RawMessage) bool {
	for _, rawChannel := range rawChannels {
		if validation.JSONType(rawChannel) != "object" {
			return false
		}
		var ch map[string]json.RawMessage
		if json.Unmarshal(rawChannel, &ch) != nil {
			return false
		}
		if validation.JSONType(ch["id"]) != "string" || validation.JSONType(ch["clips"]) != "array" {
			return false
		}
		if v, ok := ch["label"]; ok && validation.JSONType(v) != "string" {
			return false
		}
		if v, ok := ch["volume"]; ok && validation.JSONType(v) != "number" {
			return false
		}
		if v, ok := ch["pan"]; ok && validation.JSONType(v) != "number" {
			return false
		}
		if v, ok := ch["muted"]; ok && validation.JSONType(v) != "boolean" {
			return false
		}
		var rawClips []json.RawMessage
		if json.Unmarshal(ch["clips"], &rawClips) != nil {
			return false
		}
		for _, rawClip := range rawClips {
			if validation.JSONType(rawClip) != "object" {
				return false
			}
			var clip map[string]json.RawMessage
			if json.Unmarshal(rawClip, &clip) != nil {
				return false
			}
			if validation.JSONType(clip["audioUrl"]) != "string" ||
				validation.JSONType(clip["startTime"]) != "number" ||
				validation.JSONType(clip["duration"]) != "number" {
				return false
			}
			if v, ok := clip["sourceOffset"]; ok && validation.JSONType(v) != "number" {
				return false
			}
			if v, ok := clip["id"]; ok && validation.JSONType(v) != "string" {
				return false
			}
		}
		if effectsRaw, ok := ch["effects"]; ok {
			if validation.JSONType(effectsRaw) != "array" {
				return false
			}
			var rawEffects []json.RawMessage
			if json.Unmarshal(effectsRaw, &rawEffects) != nil {
				return false
			}
			for _, rawEffect := range rawEffects {
				if validation.JSONType(rawEffect) != "object" {
					return false
				}
				var effect map[string]json.RawMessage
				if json.Unmarshal(rawEffect, &effect) != nil || validation.JSONType(effect["kind"]) != "string" {
					return false
				}
				if paramsRaw, hasParams := effect["params"]; hasParams {
					if validation.JSONType(paramsRaw) != "object" {
						return false
					}
					var params map[string]json.RawMessage
					if json.Unmarshal(paramsRaw, &params) != nil {
						return false
					}
					for _, paramRaw := range params {
						kind := validation.JSONType(paramRaw)
						if kind != "number" && kind != "string" {
							return false
						}
					}
				}
			}
		}
	}
	return true
}

func parseAudioOptions(raw json.RawMessage) (Options, error) {
	var settings map[string]json.RawMessage
	if len(raw) != 0 && json.Unmarshal(raw, &settings) != nil {
		return Options{}, errors.New("`options` must be an object")
	}
	options := Options{Format: MP3}
	if format := settings["format"]; len(format) != 0 {
		if validation.JSONType(format) != "string" || json.Unmarshal(format, &options.Format) != nil ||
			options.Format != MP3 && options.Format != WAV && options.Format != FLAC {
			return Options{}, errors.New("options.format must be one of: wav, mp3, flac")
		}
	}
	invalid := errors.New("options has an invalid sampleRate, channels or bitrate")
	for _, field := range []struct {
		key    string
		target *int
	}{{"sampleRate", &options.SampleRate}, {"channels", &options.Channels}} {
		raw := settings[field.key]
		if len(raw) == 0 {
			continue
		}
		var number float64
		if validation.JSONType(raw) != "number" || json.Unmarshal(raw, &number) != nil || number < 1 || number > math.MaxInt32 || math.Trunc(number) != number {
			return Options{}, invalid
		}
		*field.target = int(number)
	}
	if bitrate := settings["bitrate"]; len(bitrate) != 0 &&
		(validation.JSONType(bitrate) != "string" || json.Unmarshal(bitrate, &options.Bitrate) != nil) {
		return Options{}, invalid
	}
	return options, nil
}

type jobResponseBody struct {
	ID         string    `json:"id"`
	Status     JobStatus `json:"status"`
	QueueName  string    `json:"queueName"`
	OutputPath string    `json:"outputPath"`
	Format     Format    `json:"format"`
	Options    Options   `json:"options"`
	EnqueuedAt string    `json:"enqueuedAt"`
	StartedAt  string    `json:"startedAt,omitempty"`
	FinishedAt string    `json:"finishedAt,omitempty"`
	Error      string    `json:"error,omitempty"`
}

func jobResponse(job Job) jobResponseBody {
	return jobResponseBody{ID: job.ID, Status: job.Status, QueueName: job.QueueName, OutputPath: job.OutputPath, Format: job.Format,
		Options: job.Options, EnqueuedAt: responseTime(job.EnqueuedAt), StartedAt: responseTime(job.StartedAt), FinishedAt: responseTime(job.FinishedAt), Error: job.Error}
}

func responseTime(value time.Time) string {
	if value.IsZero() {
		return ""
	}
	return value.UTC().Format("2006-01-02T15:04:05.000Z")
}

func writeRouteError(w http.ResponseWriter, status int, message string) {
	writeAudioResponse(w, status, map[string]string{"error": message})
}

func writeAudioResponse(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
