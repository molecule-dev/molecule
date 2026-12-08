// Package mediastreaming describes generated streams and adaptive variants.
package mediastreaming

import (
	"context"
	"errors"
	"io"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "media-streaming"

var ErrUnbonded = errors.New("media streaming provider is not configured")

type Protocol string

const (
	HLS  Protocol = "hls"
	DASH Protocol = "dash"
)

type Status string

const (
	Pending    Status = "pending"
	Processing Status = "processing"
	Ready      Status = "ready"
	Failed     Status = "error"
)

// Input supplies a trusted local path or a media stream.
type Input struct {
	Path   string
	Reader io.Reader
}

type Segment struct {
	Index    int     `json:"index"`
	Duration float64 `json:"duration"`
	URI      string  `json:"uri"`
}

type StreamOptions struct {
	SegmentDuration float64  `json:"segmentDuration,omitempty"`
	Protocol        Protocol `json:"protocol,omitempty"`
	OutputPath      string   `json:"outputPath,omitempty"`
}

type Config struct {
	SegmentDuration float64  `json:"segmentDuration,omitempty"`
	Protocol        Protocol `json:"protocol,omitempty"`
	OutputBasePath  string   `json:"outputBasePath,omitempty"`
}

type Manifest struct {
	ID          string    `json:"id"`
	Protocol    Protocol  `json:"protocol"`
	ManifestURI string    `json:"manifestUri"`
	Duration    float64   `json:"duration"`
	Segments    []Segment `json:"segments"`
}

type Profile struct {
	Name         string `json:"name"`
	Width        int    `json:"width"`
	Height       int    `json:"height"`
	VideoBitrate int    `json:"videoBitrate"`
	AudioBitrate int    `json:"audioBitrate"`
	Codec        string `json:"codec,omitempty"`
}

type Variant struct {
	Profile string `json:"profile"`
	URI     string `json:"uri"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Bitrate int    `json:"bitrate"`
}

type TranscodeResult struct {
	ID                string    `json:"id"`
	MasterManifestURI string    `json:"masterManifestUri"`
	Variants          []Variant `json:"variants"`
}

type Provider interface {
	CreateStream(context.Context, Input, StreamOptions) (Manifest, error)
	Transcode(context.Context, Input, []Profile) (TranscodeResult, error)
	GenerateManifest([]Segment, StreamOptions) (string, error)
	GetSegment(context.Context, string, int) ([]byte, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func CreateStream(ctx context.Context, registry *bond.Registry, input Input, options StreamOptions) (Manifest, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Manifest{}, err
	}
	return provider.CreateStream(ctx, input, options)
}

func Transcode(ctx context.Context, registry *bond.Registry, input Input, profiles []Profile) (TranscodeResult, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return TranscodeResult{}, err
	}
	return provider.Transcode(ctx, input, profiles)
}

func GenerateManifest(registry *bond.Registry, segments []Segment, options StreamOptions) (string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return "", err
	}
	return provider.GenerateManifest(segments, options)
}

func GetSegment(ctx context.Context, registry *bond.Registry, streamID string, index int) ([]byte, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.GetSegment(ctx, streamID, index)
}
