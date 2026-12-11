package ltx

import (
	"fmt"
	"math"
	"regexp"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/aivideo"
)

type generationRequest struct {
	Prompt        string               `json:"prompt"`
	Model         string               `json:"model"`
	Duration      *float64             `json:"duration"`
	Resolution    string               `json:"resolution"`
	FPS           *float64             `json:"fps,omitempty"`
	GenerateAudio *bool                `json:"generate_audio,omitempty"`
	CameraMotion  aivideo.CameraMotion `json:"camera_motion,omitempty"`
	ImageURI      string               `json:"image_uri,omitempty"`
}

var dimensions = regexp.MustCompile(`^[0-9]+x[0-9]+$`)

func finite(value float64) bool { return !math.IsNaN(value) && !math.IsInf(value, 0) }

func generationInput(params aivideo.GenerateParams, fallback string) (generationRequest, error) {
	model := params.Model
	if model == "" {
		model = fallback
	}
	if !slices.Contains(models, model) || params.CameraMotion != "" && !slices.Contains(motions, params.CameraMotion) ||
		len(params.Prompt) > 1<<20 || strings.TrimSpace(params.Prompt) == "" {
		return generationRequest{}, badInput()
	}
	resolution := params.Resolution
	if resolution == "" && params.Width != 0 && params.Height != 0 {
		resolution = fmt.Sprintf("%dx%d", params.Width, params.Height)
	}
	if resolution == "" {
		resolution = DefaultResolution
	}
	if !dimensions.MatchString(resolution) {
		return generationRequest{}, badInput()
	}
	request := generationRequest{
		Prompt: params.Prompt, Model: model, Resolution: resolution, CameraMotion: params.CameraMotion, GenerateAudio: params.GenerateAudio,
	}
	if params.DurationSeconds != nil {
		if !finite(*params.DurationSeconds) {
			return generationRequest{}, badInput()
		}
		duration := max(1, math.Floor(*params.DurationSeconds+0.5))
		request.Duration = &duration
	} else if !strings.HasPrefix(model, "ltx-2-5") {
		return generationRequest{}, badInput()
	}
	if params.FPS != nil {
		if !finite(*params.FPS) {
			return generationRequest{}, badInput()
		}
		fps := math.Floor(*params.FPS + 0.5)
		request.FPS = &fps
	}
	return request, nil
}
