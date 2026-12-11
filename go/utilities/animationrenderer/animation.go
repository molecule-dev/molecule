// Package animationrenderer renders typed canvas keyframes as vector or raster animation.
package animationrenderer

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image/png"
	"maps"
	"math"
	"sort"
	"strings"

	"github.com/molecule-dev/molecule/go/utilities/canvasrender"
)

type Format string

const (
	Lottie Format = "lottie"
	MP4    Format = "mp4"
	GIF    Format = "gif"
)

var (
	ErrDocument = errors.New("animation: invalid document")
	ErrAdapter  = errors.New("animation: configure the canvas and encoder adapters for raster output")
	ErrRender   = errors.New("animation: could not render the requested format")
)

type Easing string

const (
	Linear    Easing = "linear"
	Step      Easing = "step"
	EaseIn    Easing = "ease-in"
	EaseOut   Easing = "ease-out"
	EaseInOut Easing = "ease-in-out"
)

type Keyframe struct {
	Time   float64 `json:"time"`
	Value  any     `json:"value"`
	Easing Easing  `json:"easing,omitempty"`
}

type Layer struct {
	ID        string                  `json:"id"`
	Kind      string                  `json:"kind"`
	Shape     map[string]any          `json:"shape"`
	Tracks    map[string][]Keyframe   `json:"tracks,omitempty"`
	Transform *canvasrender.Transform `json:"transform,omitempty"`
	Children  []Layer                 `json:"children,omitempty"`
}

type Document struct {
	Width      int     `json:"width"`
	Height     int     `json:"height"`
	FPS        float64 `json:"fps,omitempty"`
	Duration   float64 `json:"duration"`
	Background string  `json:"background,omitempty"`
	Layers     []Layer `json:"layers"`
}

type Resolution struct {
	Width  int `json:"width"`
	Height int `json:"height"`
}

type Options struct {
	Format     Format      `json:"format,omitempty"`
	Resolution *Resolution `json:"resolution,omitempty"`
	FPS        float64     `json:"fps,omitempty"`
}

type Result struct {
	Buffer      []byte
	ContentType string
	Extension   string
	FrameCount  int
}

type Canvas interface {
	Render(context.Context, canvasrender.Document, canvasrender.Options) (canvasrender.Result, error)
}

type Encoder interface {
	Encode(context.Context, Format, [][]byte, Resolution, float64) ([]byte, error)
}

type Renderer struct {
	canvas  Canvas
	encoder Encoder
	gate    chan struct{}
}

func New(canvas Canvas, encoder Encoder, concurrency int) (*Renderer, error) {
	if concurrency < 0 || concurrency > 16 {
		return nil, ErrDocument
	}
	return &Renderer{canvas: canvas, encoder: encoder, gate: make(chan struct{}, max(1, concurrency))}, nil
}

func ApplyEasing(progress float64, easing Easing) (float64, error) {
	if math.IsNaN(progress) {
		return 0, ErrDocument
	}
	progress = min(1, max(0, progress))
	switch easing {
	case "", Linear:
		return progress, nil
	case Step:
		if progress == 1 {
			return 1, nil
		}
		return 0, nil
	case EaseIn:
		return progress * progress, nil
	case EaseOut:
		return 1 - (1-progress)*(1-progress), nil
	case EaseInOut:
		if progress < .5 {
			return 2 * progress * progress, nil
		}
		return 1 - math.Pow(2-2*progress, 2)/2, nil
	default:
		return 0, ErrDocument
	}
}

func scalar(input any) (float64, bool) {
	var number float64
	switch value := input.(type) {
	case float64:
		number = value
	case int:
		number = float64(value)
	case int64:
		number = float64(value)
	case json.Number:
		var err error
		number, err = value.Float64()
		if err != nil {
			return 0, false
		}
	default:
		return 0, false
	}
	return number, !math.IsInf(number, 0) && !math.IsNaN(number)
}

func hexColor(input string) ([]byte, error) {
	value, ok := strings.CutPrefix(input, "#")
	if !ok {
		return nil, ErrDocument
	}
	if len(value) == 3 {
		value = string([]byte{value[0], value[0], value[1], value[1], value[2], value[2]})
	}
	if len(value) != 6 && len(value) != 8 {
		return nil, ErrDocument
	}
	return hex.DecodeString(value)
}

// Lerp linearly interpolates between two numbers.
func Lerp(a, b, progress float64) float64 {
	return a + (b-a)*progress
}

// LerpColor interpolates between two CSS hex colors (#rgb, #rrggbb, or #rrggbbaa).
// Non-hex strings snap at the midpoint.
func LerpColor(left, right string, progress float64) string {
	a, aErr := hexColor(left)
	b, bErr := hexColor(right)
	if aErr != nil || bErr != nil {
		if progress < .5 {
			return left
		}
		return right
	}
	count := max(len(a), len(b))
	if len(a) < count {
		a = append(a, 255)
	}
	if len(b) < count {
		b = append(b, 255)
	}
	for index := range count {
		channel := math.Round(Lerp(float64(a[index]), float64(b[index]), progress))
		a[index] = byte(min(255, max(0, channel)))
	}
	return "#" + hex.EncodeToString(a)
}

// ValueAtTime holds samples outside a track and interpolates between keyframes.
func ValueAtTime(track []Keyframe, seconds float64) (any, error) {
	if len(track) > 4096 || math.IsNaN(seconds) || math.IsInf(seconds, 0) {
		return nil, ErrDocument
	}
	if err := validateTrack(track); err != nil {
		return nil, err
	}
	return sample(track, seconds), nil
}

func validateTrack(track []Keyframe) error {
	previous := -1.0
	for _, keyframe := range track {
		if math.IsNaN(keyframe.Time) || math.IsInf(keyframe.Time, 0) || keyframe.Time < 0 || keyframe.Time < previous {
			return ErrDocument
		}
		if _, err := ApplyEasing(.5, keyframe.Easing); err != nil {
			return err
		}
		if text, ok := keyframe.Value.(string); ok {
			if len(text) > 4096 {
				return ErrDocument
			}
		} else if _, ok := scalar(keyframe.Value); !ok {
			return ErrDocument
		}
		previous = keyframe.Time
	}
	return nil
}

func sample(track []Keyframe, seconds float64) any {
	if len(track) == 0 {
		return nil
	}
	if seconds <= track[0].Time {
		return track[0].Value
	}
	index := sort.Search(len(track), func(i int) bool { return track[i].Time >= seconds })
	if index == len(track) || seconds >= track[len(track)-1].Time {
		return track[len(track)-1].Value
	}
	a, b := track[index-1], track[index]
	progress, _ := ApplyEasing((seconds-a.Time)/(b.Time-a.Time), a.Easing)
	if x, ok := scalar(a.Value); ok {
		if y, ok := scalar(b.Value); ok {
			return Lerp(x, y, progress)
		}
	}
	if x, ok := a.Value.(string); ok {
		if y, ok := b.Value.(string); ok {
			return LerpColor(x, y, progress)
		}
	}
	if progress >= 1 {
		return b.Value
	}
	return a.Value
}

func layerKind(kind string) bool {
	switch kind {
	case "rect", "ellipse", "line", "path", "text", "image", "group":
		return true
	default:
		return false
	}
}

func trackKey(key string) bool {
	switch key {
	case "x", "y", "width", "height", "x1", "y1", "x2", "y2", "radius", "fill", "stroke", "strokeWidth", "d", "text",
		"fontFamily", "fontSize", "fontWeight", "align", "baseline", "rotation", "scaleX", "scaleY", "opacity",
		"transform.x", "transform.y", "transform.rotation", "transform.scaleX", "transform.scaleY", "transform.opacity":
		return true
	default:
		return false
	}
}

func validateLayers(layers []Layer, depth int, count *int) error {
	if depth > 32 {
		return ErrDocument
	}
	for _, layer := range layers {
		*count++
		if *count > 512 || layer.ID == "" || len(layer.ID) > 128 || !layerKind(layer.Kind) || len(layer.Tracks) > 24 || len(layer.Shape) > 64 ||
			len(layer.Children) != 0 && layer.Kind != "group" {
			return ErrDocument
		}
		for key, track := range layer.Tracks {
			if !trackKey(key) || len(track) > 4096 || validateTrack(track) != nil {
				return ErrDocument
			}
		}
		if err := validateLayers(layer.Children, depth+1, count); err != nil {
			return err
		}
	}
	return nil
}

func snapshotLayer(layer Layer, seconds float64) (canvasrender.Layer, error) {
	fields := make(map[string]any, len(layer.Shape)+len(layer.Tracks)+1)
	maps.Copy(fields, layer.Shape)
	fields["kind"] = layer.Kind
	delete(fields, "children")
	delete(fields, "transform")
	var transform map[string]any
	if layer.Transform != nil {
		data, err := json.Marshal(layer.Transform)
		if err != nil || json.Unmarshal(data, &transform) != nil {
			return canvasrender.Layer{}, ErrDocument
		}
	}
	topTransform := map[string]any{}
	explicitTransform := map[string]any{}
	for key, track := range layer.Tracks {
		value := sample(track, seconds)
		if value == nil {
			continue
		}
		if property, ok := strings.CutPrefix(key, "transform."); ok {
			explicitTransform[property] = value
		} else if key == "rotation" || key == "scaleX" || key == "scaleY" || key == "opacity" {
			topTransform[key] = value
		} else {
			fields[key] = value
		}
	}
	if transform != nil || len(explicitTransform) > 0 {
		if transform == nil {
			transform = make(map[string]any, len(topTransform)+len(explicitTransform))
		}
		maps.Copy(transform, topTransform)
		maps.Copy(transform, explicitTransform)
		fields["transform"] = transform
	} else {
		maps.Copy(fields, topTransform)
	}
	data, err := json.Marshal(fields)
	if err != nil || len(data) > 4<<20 {
		return canvasrender.Layer{}, ErrDocument
	}
	var output canvasrender.Layer
	if err := json.Unmarshal(data, &output); err != nil {
		return canvasrender.Layer{}, ErrDocument
	}
	for _, child := range layer.Children {
		snapshot, err := snapshotLayer(child, seconds)
		if err != nil {
			return canvasrender.Layer{}, err
		}
		output.Children = append(output.Children, snapshot)
	}
	return output, nil
}

func snapshot(doc Document, seconds float64) (canvasrender.Document, error) {
	result := canvasrender.Document{Width: float64(doc.Width), Height: float64(doc.Height), Background: doc.Background,
		Layers: make([]canvasrender.Layer, 0, len(doc.Layers))}
	for _, layer := range doc.Layers {
		output, err := snapshotLayer(layer, seconds)
		if err != nil {
			return canvasrender.Document{}, err
		}
		result.Layers = append(result.Layers, output)
	}
	return result, nil
}

func Snapshot(doc Document, seconds float64) (canvasrender.Document, error) {
	count := 0
	if doc.Width <= 0 || doc.Height <= 0 || math.IsNaN(seconds) || math.IsInf(seconds, 0) || validateLayers(doc.Layers, 0, &count) != nil {
		return canvasrender.Document{}, ErrDocument
	}
	return snapshot(doc, seconds)
}

func plan(doc Document, options Options) (Resolution, float64, int, Format, error) {
	resolution := Resolution{doc.Width, doc.Height}
	if options.Resolution != nil {
		resolution = *options.Resolution
	}
	fps := options.FPS
	if fps == 0 {
		fps = doc.FPS
	}
	if fps == 0 {
		fps = 30
	}
	format := options.Format
	if format == "" {
		format = Lottie
	}
	if !(fps > 0 && fps <= 120) || !(doc.Duration > 0 && doc.Duration <= 120) || doc.Width <= 0 || doc.Height <= 0 ||
		resolution.Width <= 0 || resolution.Height <= 0 || resolution.Width > 4096 || resolution.Height > 4096 ||
		resolution.Width*resolution.Height > 16<<20 || (format == MP4 && (resolution.Width%2 != 0 || resolution.Height%2 != 0)) {
		return Resolution{}, 0, 0, "", ErrDocument
	}
	frames := max(1, int(math.Floor(fps*doc.Duration)))
	count := 0
	if frames > 3600 || format != Lottie && format != GIF && format != MP4 ||
		validateLayers(doc.Layers, 0, &count) != nil || frames*max(1, count) > 64_000 {
		return Resolution{}, 0, 0, "", ErrDocument
	}
	return resolution, fps, frames, format, nil
}

// Render evaluates the timeline under a bounded concurrency budget.
func (r *Renderer) Render(ctx context.Context, doc Document, options Options) (Result, error) {
	return r.render(ctx, doc, options, func(int) {})
}

func (r *Renderer) render(ctx context.Context, doc Document, options Options, progress func(int)) (Result, error) {
	resolution, fps, frames, format, err := plan(doc, options)
	if err != nil {
		return Result{}, err
	}
	select {
	case r.gate <- struct{}{}:
		defer func() { <-r.gate }()
	case <-ctx.Done():
		return Result{}, ctx.Err()
	}
	if format == Lottie {
		data, err := lottie(ctx, doc, resolution, fps, frames)
		if err != nil {
			return Result{}, err
		}
		progress(frames)
		return Result{data, "application/json", "json", frames}, nil
	}
	if r.canvas == nil || r.encoder == nil {
		return Result{}, ErrAdapter
	}
	images := make([][]byte, 0, frames)
	remaining := 128 << 20
	for index := range frames {
		if ctx.Err() != nil {
			return Result{}, ctx.Err()
		}
		frame, err := snapshot(doc, float64(index)/fps)
		if err != nil {
			return Result{}, err
		}
		result, err := r.canvas.Render(ctx, frame, canvasrender.Options{Format: canvasrender.PNG, Width: float64(resolution.Width), Height: float64(resolution.Height)})
		if err != nil {
			if ctx.Err() != nil {
				return Result{}, ctx.Err()
			}
			return Result{}, ErrRender
		}
		metadata, err := png.DecodeConfig(bytes.NewReader(result.Buffer))
		if err != nil || metadata.Width != resolution.Width || metadata.Height != resolution.Height || len(result.Buffer) > remaining {
			return Result{}, ErrRender
		}
		remaining -= len(result.Buffer)
		images = append(images, result.Buffer)
		progress(index + 1)
	}
	output, err := r.encoder.Encode(ctx, format, images, resolution, fps)
	if ctx.Err() != nil {
		return Result{}, ctx.Err()
	}
	if err != nil || len(output) < 12 || len(output) > 128<<20 ||
		format == GIF && string(output[:3]) != "GIF" || format == MP4 && string(output[4:8]) != "ftyp" {
		return Result{}, ErrRender
	}
	if format == GIF {
		return Result{output, "image/gif", "gif", frames}, nil
	}
	return Result{output, "video/mp4", "mp4", frames}, nil
}
