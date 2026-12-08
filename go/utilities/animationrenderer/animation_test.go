package animationrenderer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/gif"
	"image/png"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/utilities/canvasrender"
)

func TestAnimationKeyframesAndLottieShapes(t *testing.T) {
	position := []Keyframe{{Time: 0, Value: 2, Easing: EaseIn}, {Time: 1, Value: 18}}
	colors := []Keyframe{{Time: 0, Value: "#000"}, {Time: 1, Value: "#ffffff00"}}
	if value, err := ValueAtTime(position, .5); err != nil || value != float64(6) {
		t.Fatalf("expected ease-in numeric interpolation: %v %v", value, err)
	}
	if value, err := ValueAtTime(colors, .5); err != nil || value != "#80808080" {
		t.Fatalf("expected alpha-aware color interpolation: %v %v", value, err)
	}
	if value, err := ValueAtTime(position, 5); err != nil || value != 18 {
		t.Fatalf("expected the final value to hold: %v %v", value, err)
	}
	if _, err := ValueAtTime([]Keyframe{{Time: 2, Value: 1}, {Time: 1, Value: 2}}, 1); !errors.Is(err, ErrDocument) {
		t.Fatalf("unsorted keyframes returned %v", err)
	}
	doc := Document{Width: 30, Height: 20, FPS: 4, Duration: 1, Background: "#ffffff", Layers: []Layer{{ID: "go-group", Kind: "group",
		Children: []Layer{{ID: "go-rect", Kind: "rect", Shape: map[string]any{"width": 10, "height": 10, "radius": 2},
			Tracks: map[string][]Keyframe{"x": position, "fill": colors, "transform.rotation": {{Time: 0, Value: 0}, {Time: 1, Value: 90}}}}}}}}
	frame, err := Snapshot(doc, .5)
	if err != nil {
		t.Fatal(err)
	}
	if rect := frame.Layers[0].Children[0]; rect.X != 6 || rect.Width != 10 || rect.Fill != "#80808080" || rect.Transform.Rotation != 45 {
		t.Fatal("animation keyframes did not produce the expected canvas shape")
	}
	renderer, err := New(nil, nil, 1)
	if err != nil {
		t.Fatal(err)
	}
	result, err := renderer.Render(t.Context(), doc, Options{})
	if err != nil || result.Extension != "json" || result.FrameCount != 4 {
		t.Fatalf("Lottie serialization failed: %v", err)
	}
	var data struct {
		Width  int               `json:"w"`
		Height int               `json:"h"`
		Frames int               `json:"op"`
		Layers []json.RawMessage `json:"layers"`
	}
	if err := json.Unmarshal(result.Buffer, &data); err != nil || data.Frames != 4 || data.Width != 30 || data.Height != 20 || len(data.Layers) != 2 ||
		!bytes.Contains(data.Layers[0], []byte(`"ty":"rc"`)) || !bytes.Contains(data.Layers[0], []byte(`"a":1`)) {
		t.Fatal("the Lottie document omitted the animated rounded rectangle")
	}
	if _, err := renderer.Render(t.Context(), doc, Options{Format: GIF}); !errors.Is(err, ErrAdapter) {
		t.Fatal("the renderer did not report its missing raster adapter")
	}
}

type fixtureCanvas struct{}

func (fixtureCanvas) Render(_ context.Context, scene canvasrender.Document, options canvasrender.Options) (canvasrender.Result, error) {
	bitmap := image.NewNRGBA(image.Rect(0, 0, int(options.Width), int(options.Height)))
	x := int(scene.Layers[0].X)
	for y := 0; y < bitmap.Bounds().Dy(); y++ {
		for p := 0; p < bitmap.Bounds().Dx(); p++ {
			pixel := color.NRGBA{A: 255, R: 30, G: 200, B: 100}
			if p >= x && p < x+4 {
				pixel = color.NRGBA{A: 255, R: 200, G: 30, B: 50}
			}
			bitmap.SetNRGBA(p, y, pixel)
		}
	}
	var result bytes.Buffer
	if err := png.Encode(&result, bitmap); err != nil {
		return canvasrender.Result{}, err
	}
	return canvasrender.Result{Buffer: result.Bytes(), ContentType: "image/png", Extension: "png"}, nil
}

func TestAnimationFFmpegGIFAndMP4Live(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_FFMPEG") != "1" {
		t.Skip("set MOLECULE_TEST_FFMPEG=1 for actual animation encoding")
	}
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Fatal("required FFmpeg is unavailable")
	}
	app, err := New(fixtureCanvas{}, FFmpegEncoder{}, 1)
	if err != nil {
		t.Fatal(err)
	}
	doc := Document{Width: 24, Height: 16, FPS: 5, Duration: .6, Layers: []Layer{{ID: "go-line", Kind: "rect",
		Shape: map[string]any{"width": 4, "height": 16}, Tracks: map[string][]Keyframe{"x": {{Time: 0, Value: 0}, {Time: .6, Value: 12}}}}}}
	animation, err := app.Render(t.Context(), doc, Options{Format: GIF})
	if err != nil || animation.FrameCount != 3 || animation.ContentType != "image/gif" {
		t.Fatalf("animated GIF could not be encoded: %v", err)
	}
	frames, err := gif.DecodeAll(bytes.NewReader(animation.Buffer))
	if err != nil || len(frames.Image) != 3 || frames.Config.Width != 24 || frames.Config.Height != 16 {
		t.Fatal("the GIF did not preserve all three frames at the requested size")
	}
	r0, _, _, _ := frames.Image[0].At(1, 5).RGBA()
	r2, _, _, _ := frames.Image[2].At(1, 5).RGBA()
	if r0 <= r2 {
		t.Fatal("the rendered rectangle did not move between GIF frames")
	}
	video, err := app.Render(t.Context(), doc, Options{Format: MP4})
	if err != nil || video.FrameCount != 3 || video.ContentType != "video/mp4" || string(video.Buffer[4:8]) != "ftyp" ||
		!strings.Contains(string(video.Buffer), "moov") {
		t.Fatalf("MP4 did not contain a valid timed result: %v", err)
	}
}
