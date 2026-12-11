package animationrenderer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/utilities/canvasrender"
)

func TestAnimationInterpolationAndSnapshotParity(t *testing.T) {
	for _, tc := range []struct {
		name     string
		progress float64
		easing   Easing
		want     float64
	}{
		{"clamp-low", -0.5, Linear, 0},
		{"clamp-high", 1.5, Linear, 1},
		{"linear", 0.4, Linear, 0.4},
		{"default-linear", 0.4, "", 0.4},
		{"step-mid", 0.99, Step, 0},
		{"step-end", 1.0, Step, 1},
		{"ease-in", 0.5, EaseIn, 0.25},
		{"ease-out", 0.5, EaseOut, 0.75},
		{"ease-in-out-first", 0.25, EaseInOut, 0.125},
		{"ease-in-out-second", 0.75, EaseInOut, 0.875},
	} {
		got, err := ApplyEasing(tc.progress, tc.easing)
		if err != nil || math.Abs(got-tc.want) > 1e-9 {
			t.Fatalf("%s: ApplyEasing(%v, %q) = %v, %v; want %v", tc.name, tc.progress, tc.easing, got, err, tc.want)
		}
	}
	if _, err := ApplyEasing(math.NaN(), Linear); !errors.Is(err, ErrDocument) {
		t.Fatalf("NaN progress returned %v", err)
	}
	if _, err := ApplyEasing(0.5, Easing("bounce")); !errors.Is(err, ErrDocument) {
		t.Fatalf("unknown easing returned %v", err)
	}
	if got := Lerp(10, 30, 0.25); got != 15 {
		t.Fatalf("Lerp = %v, want 15", got)
	}
	if got := LerpColor("#000000", "#ffffff", 0.5); got != "#808080" {
		t.Fatalf("LerpColor mid = %q, want #808080", got)
	}
	if got := LerpColor("#000000", "#ffffff", 2); got != "#ffffff" {
		t.Fatalf("LerpColor clamped high = %q, want #ffffff", got)
	}
	if got := LerpColor("#000000", "#ffffff", -1); got != "#000000" {
		t.Fatalf("LerpColor clamped low = %q, want #000000", got)
	}
	if got := LerpColor("red", "blue", 0.25); got != "red" {
		t.Fatalf("non-hex low snap = %q, want red", got)
	}
	if got := LerpColor("red", "blue", 0.75); got != "blue" {
		t.Fatalf("non-hex high snap = %q, want blue", got)
	}

	if v, err := ValueAtTime(nil, 0.5); err != nil || v != nil {
		t.Fatalf("empty track = %v, %v", v, err)
	}
	if v, err := ValueAtTime([]Keyframe{{Time: 1, Value: 42}}, 0); err != nil || v != 42 {
		t.Fatalf("single keyframe = %v, %v", v, err)
	}
	dups := []Keyframe{{Time: 0, Value: 0}, {Time: 1, Value: 10}, {Time: 1, Value: 20}, {Time: 2, Value: 30}}
	if v, err := ValueAtTime(dups, 1); err != nil || v != 10.0 {
		t.Fatalf("duplicate timestamp at t=1 = %v, %v", v, err)
	}
	if v, err := ValueAtTime(dups, 1.5); err != nil || v != 25.0 {
		t.Fatalf("duplicate timestamp at t=1.5 = %v, %v", v, err)
	}
	mixed := []Keyframe{{Time: 0, Value: 10}, {Time: 1, Value: "auto"}}
	if v, err := ValueAtTime(mixed, 0.5); err != nil || v != 10 {
		t.Fatalf("mixed track mid = %v, %v", v, err)
	}
	if v, err := ValueAtTime(mixed, 1); err != nil || v != "auto" {
		t.Fatalf("mixed track end = %v, %v", v, err)
	}

	doc := Document{
		Width:    100,
		Height:   80,
		FPS:      0.5,
		Duration: 4,
		Layers: []Layer{{
			ID:        "box",
			Kind:      "rect",
			Shape:     map[string]any{"x": 5, "y": 5, "width": 20, "height": 10, "fill": "#000000"},
			Transform: &canvasrender.Transform{X: 2},
			Tracks: map[string][]Keyframe{
				"opacity":     {{Time: 0, Value: 0}, {Time: 4, Value: 1}},
				"transform.y": {{Time: 0, Value: 0}, {Time: 4, Value: 8}},
			},
		}},
	}
	snap, err := Snapshot(doc, 2)
	if err != nil {
		t.Fatal(err)
	}
	got := snap.Layers[0]
	if got.Transform == nil || got.Transform.X != 2 || got.Transform.Y != 4 || got.Transform.Opacity == nil || *got.Transform.Opacity != 0.5 {
		t.Fatalf("snapshot transform merge failed: %+v", got.Transform)
	}
	renderer, err := New(nil, nil, 1)
	if err != nil {
		t.Fatal(err)
	}
	res, err := renderer.Render(t.Context(), doc, Options{Format: Lottie})
	if err != nil || res.FrameCount != 2 {
		t.Fatalf("fractional FPS lottie render = %d frames, %v", res.FrameCount, err)
	}
}

type stubAnimationEncoder struct {
	format  Format
	frames  int
	fps     float64
	payload []byte
}

func (e *stubAnimationEncoder) Encode(_ context.Context, format Format, frames [][]byte, _ Resolution, fps float64) ([]byte, error) {
	e.format = format
	e.frames = len(frames)
	e.fps = fps
	return e.payload, nil
}

type stubAnimationCanvas struct{ calls int }

func (c *stubAnimationCanvas) Render(_ context.Context, _ canvasrender.Document, opts canvasrender.Options) (canvasrender.Result, error) {
	c.calls++
	img := image.NewNRGBA(image.Rect(0, 0, int(opts.Width), int(opts.Height)))
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return canvasrender.Result{}, err
	}
	return canvasrender.Result{Buffer: buf.Bytes(), ContentType: "image/png", Extension: "png"}, nil
}

func TestAnimationLottieTextAndImageLayers(t *testing.T) {
	var rawPNG bytes.Buffer
	if err := png.Encode(&rawPNG, image.NewNRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	doc := Document{
		Width:      120,
		Height:     60,
		FPS:        2,
		Duration:   1,
		Background: "rgb(255, 255, 255)",
		Layers: []Layer{
			{
				ID:   "mixed-group",
				Kind: "group",
				Children: []Layer{
					{
						ID:   "title",
						Kind: "text",
						Shape: map[string]any{
							"x": 10, "y": 20, "text": "hello", "fontSize": 18,
							"fontFamily": "Inter", "fill": "rgb(10, 20, 30)", "align": "center",
						},
						Tracks: map[string][]Keyframe{
							"text":              {{Time: 0, Value: "hello"}, {Time: 1, Value: "world"}},
							"transform.opacity": {{Time: 0, Value: 0.5}, {Time: 1, Value: 1}},
						},
					},
					{
						ID:    "photo",
						Kind:  "image",
						Shape: map[string]any{"x": 4, "y": 4, "width": 16, "height": 12, "data": "data:image/png;base64,iVBORw0KGgo="},
					},
					{
						ID:    "badge",
						Kind:  "ellipse",
						Shape: map[string]any{"x": 2, "y": 2, "width": 10, "height": 10, "fill": "rgba(0, 128, 255, 0.5)"},
					},
				},
			},
		},
	}

	canvas := &stubAnimationCanvas{}
	enc := &stubAnimationEncoder{payload: append([]byte("GIF89a"), make([]byte, 16)...)}
	renderer, err := New(canvas, enc, 1)
	if err != nil {
		t.Fatal(err)
	}

	lottieRes, err := renderer.Render(t.Context(), doc, Options{Format: Lottie})
	if err != nil {
		t.Fatalf("lottie render with text & image layers failed: %v", err)
	}
	var parsed struct {
		Assets []struct {
			ID string `json:"id"`
			P  string `json:"p"`
		} `json:"assets"`
		Layers []struct {
			Type   int    `json:"ty"`
			Name   string `json:"nm"`
			RefID  string `json:"refId"`
			Parent int    `json:"parent"`
		} `json:"layers"`
	}
	if err := json.Unmarshal(lottieRes.Buffer, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Assets) != 1 || !strings.HasPrefix(parsed.Assets[0].P, "data:image/png;base64,") {
		t.Fatalf("expected embedded image asset, got %+v", parsed.Assets)
	}
	var sawNull, sawText, sawImage, sawShape bool
	for _, layer := range parsed.Layers {
		switch layer.Type {
		case 3:
			sawNull = layer.Name == "mixed-group"
		case 5:
			sawText = layer.Name == "title" && layer.Parent != 0
		case 2:
			sawImage = layer.Name == "photo" && layer.RefID == "image_0" && layer.Parent != 0
		case 4:
			if layer.Name == "badge" && layer.Parent != 0 {
				sawShape = true
			}
		}
	}
	if !sawNull || !sawText || !sawImage || !sawShape {
		t.Fatalf("mixed group lottie layers missing expected types: %+v", parsed.Layers)
	}

	// Verify raster GIF pipeline + Queue.Result cloning
	q, err := renderer.Queue(4)
	if err != nil {
		t.Fatal(err)
	}
	job, err := q.Submit("gif-job", doc, Options{Format: GIF})
	if err != nil {
		t.Fatal(err)
	}
	res, err := job.Wait(t.Context())
	if err != nil || res.ContentType != "image/gif" || res.Extension != "gif" || res.FrameCount != 2 {
		t.Fatalf("gif queue render = %+v, %v", res, err)
	}
	if canvas.calls != 2 || enc.format != GIF || enc.frames != 2 || enc.fps != 2 {
		t.Fatalf("unexpected stub pipeline calls: canvas=%d enc=%+v", canvas.calls, enc)
	}
	stored, ok := q.Result("gif-job")
	if !ok || !bytes.Equal(stored.Buffer, res.Buffer) {
		t.Fatalf("Queue.Result missing completed render: ok=%v", ok)
	}
	stored.Buffer[0] = 'X'
	storedAgain, _ := q.Result("gif-job")
	if storedAgain.Buffer[0] != 'G' {
		t.Fatal("Queue.Result aliased internal buffer")
	}

	// Verify MP4 pipeline with valid ftyp payload
	enc.payload = []byte{0, 0, 0, 12, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm'}
	mp4Res, err := renderer.Render(t.Context(), doc, Options{Format: MP4})
	if err != nil || mp4Res.ContentType != "video/mp4" || mp4Res.Extension != "mp4" {
		t.Fatalf("mp4 render = %+v, %v", mp4Res, err)
	}
}

func TestAnimationHTTPValidationParity(t *testing.T) {
	renderer, err := New(nil, nil, 1)
	if err != nil {
		t.Fatal(err)
	}
	q, err := renderer.Queue(8)
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHTTPHandler(q, HTTPOptions{
		Owner: func(r *http.Request) string { return r.Header.Get("X-Owner") },
		Validate: func(_ context.Context, doc Document, _ Options) error {
			if doc.Duration > 5 {
				return errors.New("duration exceeds tenant tier")
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	const validDoc = `{"width":40,"height":40,"duration":1,"fps":4,"layers":[{"id":"l1","kind":"rect","shape":{"x":0,"y":0,"width":10,"height":10}}]}`
	cases := []struct {
		body string
		want string
	}{
		{`[]`, "Request body must be a JSON object"},
		{`{}`, "Request body must contain `doc` (the animation document)"},
		{`{"doc":{"width":10,"height":10,"duration":1}}`, "doc.layers must be an array"},
		{`{"doc":{"width":"10","height":10,"duration":1,"layers":[]}}`, "doc.width and doc.height must be numbers"},
		{`{"doc":{"width":10,"height":10,"duration":0,"layers":[]}}`, "doc.duration must be a positive number"},
		{`{"doc":{"width":10,"height":10,"duration":1,"fps":null,"layers":[]}}`, "doc has invalid dimensions, duration, fps or background"},
		{`{"doc":{"width":10,"height":10,"duration":1,"background":null,"layers":[]}}`, "doc has invalid dimensions, duration, fps or background"},
		{`{"doc":{"width":10,"height":10,"duration":1,"layers":[{"id":"a","kind":"rect","shape":null}]}}`, "doc.layers contains a malformed animation layer"},
		{`{"doc":{"width":10,"height":10,"duration":1,"layers":[{"id":"a","kind":"bad","shape":{}}]}}`, "doc.layers contains a malformed animation layer"},
		{`{"doc":{"width":10,"height":10,"duration":1,"layers":[{"id":"a","kind":"rect","shape":{},"transform":{"x":null}}]}}`, "doc.layers contains a malformed animation layer"},
		{`{"doc":{"width":10,"height":10,"duration":1,"layers":[{"id":"a","kind":"rect","shape":{},"tracks":{"x":[{"time":0,"value":1,"easing":"invalid"}]}}]}}`, "doc.layers contains a malformed animation layer"},
		{`{"doc":` + validDoc + `,"options":{"format":null}}`, "options.format must be one of: lottie, mp4, gif"},
		{`{"doc":` + validDoc + `,"options":{"resolution":null}}`, "options has an invalid resolution, fps or jobId"},
		{`{"doc":` + validDoc + `,"options":{"resolution":{"width":10}}}`, "options has an invalid resolution, fps or jobId"},
		{`{"doc":` + validDoc + `,"options":{"fps":null}}`, "options has an invalid resolution, fps or jobId"},
		{`{"doc":` + validDoc + `,"options":{"jobId":null}}`, "options has an invalid resolution, fps or jobId"},
		{`{"doc":{"width":10,"height":10,"duration":10,"layers":[]}}`, "duration exceeds tenant tier"},
	}

	for _, tc := range cases {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/animation/render", strings.NewReader(tc.body))
		req.Header.Set("X-Owner", "owner-1")
		handler.ServeHTTP(rec, req)
		var decoded map[string]string
		if rec.Code != http.StatusBadRequest || json.Unmarshal(rec.Body.Bytes(), &decoded) != nil || decoded["error"] != tc.want {
			t.Fatalf("body=%s => status %d body=%s, want 400 %q", tc.body, rec.Code, rec.Body.String(), tc.want)
		}
	}

	// Missing ID on DELETE returns 400
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodDelete, "/animation/render", nil)
	req.Header.Set("X-Owner", "owner-1")
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "Missing job id") {
		t.Fatalf("DELETE without id => status %d body=%s", rec.Code, rec.Body.String())
	}
}
