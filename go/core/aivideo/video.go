// Package aivideo defines asynchronous video generation and optional upscaling.
package aivideo

import (
	"context"
	"errors"
	"fmt"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "ai-video-generation"

type Config struct {
	APIKey       string
	DefaultModel string
	BaseURL      string
}

var (
	ErrProvider = errors.New("AI video: configure a video generation provider")
	ErrInput    = errors.New("AI video: invalid request")
	ErrUpstream = errors.New("AI video: upstream request failed")
	ErrResponse = errors.New("AI video: upstream response could not be used")
)

type CameraMotion string

const (
	DollyIn    CameraMotion = "dolly_in"
	DollyOut   CameraMotion = "dolly_out"
	DollyLeft  CameraMotion = "dolly_left"
	DollyRight CameraMotion = "dolly_right"
	JibUp      CameraMotion = "jib_up"
	JibDown    CameraMotion = "jib_down"
	Static     CameraMotion = "static"
	FocusShift CameraMotion = "focus_shift"
)

// Media selects one representation of the input.
type Media struct {
	Data   []byte
	Base64 string
	URL    string
}

type GenerateParams struct {
	Prompt          string       `json:"prompt"`
	NegativePrompt  string       `json:"negativePrompt,omitempty"`
	Image           *Media       `json:"image,omitempty"`
	Model           string       `json:"model,omitempty"`
	Width           int          `json:"width,omitempty"`
	Height          int          `json:"height,omitempty"`
	Resolution      string       `json:"resolution,omitempty"`
	FPS             *float64     `json:"fps,omitempty"`
	DurationSeconds *float64     `json:"durationSeconds,omitempty"`
	GenerateAudio   *bool        `json:"generateAudio,omitempty"`
	Seed            *int64       `json:"seed,omitempty"`
	Steps           *int         `json:"steps,omitempty"`
	GuidanceScale   *float64     `json:"guidanceScale,omitempty"`
	CameraMotion    CameraMotion `json:"cameraMotion,omitempty"`
}

type Job struct {
	ID        string `json:"id"`
	Model     string `json:"model"`
	CreatedAt string `json:"createdAt,omitempty"`
}

type State string

const (
	Pending    State = "pending"
	Processing State = "processing"
	Completed  State = "completed"
	Failed     State = "failed"
)

type JobError struct {
	Type    string `json:"type,omitempty"`
	Message string `json:"message"`
}

type Result struct {
	URL             string   `json:"url,omitempty"`
	ExpiresAt       string   `json:"expiresAt,omitempty"`
	Data            []byte   `json:"data,omitempty"`
	MIMEType        string   `json:"mimeType,omitempty"`
	DurationSeconds *float64 `json:"durationSeconds,omitempty"`
	Seed            *int64   `json:"seed,omitempty"`
}

type JobStatus struct {
	ID          string    `json:"id"`
	Status      State     `json:"status"`
	Model       string    `json:"model,omitempty"`
	CreatedAt   string    `json:"createdAt,omitempty"`
	CompletedAt string    `json:"completedAt,omitempty"`
	Error       *JobError `json:"error,omitempty"`
	Result      *Result   `json:"result,omitempty"`
}

type UpscaleParams struct {
	Video  Media
	Factor *float64
	Prompt string
}

type Provider interface {
	Name() string
	Generate(context.Context, GenerateParams) (Job, error)
	GetStatus(context.Context, string) (JobStatus, error)
}

type Upscaler interface {
	Upscale(context.Context, UpscaleParams) (Job, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, bool) {
	return bond.GetSingleton[Provider](registry, Category)
}

func HasProvider(registry *bond.Registry) bool {
	_, exists := GetProvider(registry)
	return exists
}

func RequireProvider(registry *bond.Registry) (Provider, error) {
	provider, err := bond.RequireSingleton[Provider](registry, Category)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrProvider, err)
	}
	return provider, nil
}
