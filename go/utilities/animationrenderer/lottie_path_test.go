package animationrenderer

import (
	"bytes"
	"context"
	"encoding/json"
	"image/png"
	"os"
	"os/exec"
	"testing"
	"time"
)

func TestAnimationLottieSVGPaths(t *testing.T) {
	const shape = "M8,10C12,2 22,2 30,10Q34,16 30,22H8Z M42,10 L56,10 V24 H42 Z"
	renderer, err := New(nil, nil, 1)
	if err != nil {
		t.Fatal(err)
	}
	doc := Document{Width: 64, Height: 32, FPS: 4, Duration: 1, Layers: []Layer{{ID: "go-path", Kind: "path",
		Shape: map[string]any{"d": shape, "fill": "#0080ff"}}}}
	rendered, err := renderer.Render(t.Context(), doc, Options{Format: Lottie})
	if err != nil {
		t.Fatal(err)
	}
	var result struct {
		Name   string `json:"nm"`
		Layers []struct {
			Shapes []struct {
				Items []struct {
					Type     string `json:"ty"`
					Geometry struct {
						Animated int             `json:"a"`
						Values   json.RawMessage `json:"k"`
					} `json:"ks"`
				} `json:"it"`
			} `json:"shapes"`
		} `json:"layers"`
	}
	if json.Unmarshal(rendered.Buffer, &result) != nil || result.Name != "molecule-animation" || len(result.Layers) != 1 || len(result.Layers[0].Shapes) != 1 {
		t.Fatal("Lottie lost the path layer")
	}
	items := result.Layers[0].Shapes[0].Items
	if len(items) != 4 || items[0].Type != "sh" || items[1].Type != "sh" || items[2].Type != "fl" || items[3].Type != "tr" {
		t.Fatal("the path layer lost its subpaths, fill, or transform")
	}
	var first, second lottiePath
	if json.Unmarshal(items[0].Geometry.Values, &first) != nil || json.Unmarshal(items[1].Geometry.Values, &second) != nil ||
		!first.Closed || !second.Closed || len(first.Vertices) != 4 || len(second.Vertices) != 4 || len(first.Outgoing) != 4 || len(first.Incoming) != 4 ||
		first.Vertices[1] != (lottiePoint{30, 10}) || first.Outgoing[0] != (lottiePoint{4, -8}) || first.Incoming[1] != (lottiePoint{-8, -8}) ||
		first.Outgoing[1] != (lottiePoint{8.0 / 3, 4}) || first.Incoming[2] != (lottiePoint{8.0 / 3, -4}) || second.Vertices[2] != (lottiePoint{56, 24}) {
		t.Fatal("Lottie did not preserve the SVG curve controls or subpath geometry")
	}
	t.Run("hold-path-keyframes", func(t *testing.T) {
		animated := doc
		animated.Layers = []Layer{{ID: "go-animated-path", Kind: "path", Shape: map[string]any{"fill": "#0080ff"},
			Tracks: map[string][]Keyframe{"d": {{Time: 0, Value: "M8,10 L16,10 L16,24 Z"}, {Time: 1, Value: "M20,10 L28,10 L28,24 Z"}}}}}
		encoded, err := renderer.Render(t.Context(), animated, Options{Format: Lottie})
		if err != nil || json.Unmarshal(encoded.Buffer, &result) != nil || len(result.Layers) != 1 ||
			len(result.Layers[0].Shapes) != 1 || len(result.Layers[0].Shapes[0].Items) != 3 {
			t.Fatal("could not render the changing SVG path")
		}
		geometry := result.Layers[0].Shapes[0].Items[0].Geometry
		var keys []struct {
			Frame int          `json:"t"`
			Hold  int          `json:"h"`
			Paths []lottiePath `json:"s"`
		}
		if geometry.Animated != 1 || json.Unmarshal(geometry.Values, &keys) != nil || len(keys) != 2 {
			t.Fatal("the animated SVG path lost its discrete keyframes")
		}
		for index, key := range keys {
			if key.Frame != index*2 || key.Hold != 1 || len(key.Paths) != 1 || len(key.Paths[0].Vertices) != 3 ||
				key.Paths[0].Vertices[0] != (lottiePoint{float64(8 + index*12), 10}) {
				t.Fatal("a Lottie keyframe did not hold the expected path geometry")
			}
		}
	})
	t.Run("chromium", func(t *testing.T) {
		reference, chromium := os.Getenv("MOLECULE_TEST_LOTTIE_NODE_DIR"), os.Getenv("MOLECULE_TEST_CHROMIUM_EXECUTABLE")
		if reference == "" || chromium == "" {
			t.Skip("requires the pinned Lottie player and Chromium")
		}
		const script = `
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
const require = createRequire(import.meta.url);
const data = JSON.parse(readFileSync(0,'utf8'));
const browser = await chromium.launch({executablePath: process.argv[1], chromiumSandbox: process.argv[2] !== '1'});
try {
  const page = await browser.newPage({viewport: {width: 64, height: 32}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.name));
  await page.setContent('<body style="margin:0"><main id="go-animation" style="width:64px;height:32px"></main>');
  await page.addScriptTag({path: require.resolve('lottie-web/build/player/lottie.min.js')});
  await page.evaluate(animationData => new Promise((resolve, reject) => {
    const animation = lottie.loadAnimation({container: document.querySelector('#go-animation'), renderer: 'svg',
      loop: false, autoplay: false, animationData});
    animation.addEventListener('DOMLoaded', () => { animation.goToAndStop(0, true); resolve(); });
    animation.addEventListener('data_failed', () => reject(new Error('Lottie data failed')));
  }), data);
  if (errors.length) throw new Error('Chromium reported a page error');
  process.stdout.write(await page.screenshot());
} finally {
  await browser.close();
}
`
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
		defer cancel()
		command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, chromium, os.Getenv("MOLECULE_TEST_CHROMIUM_NO_SANDBOX"))
		command.Dir = reference
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "TMPDIR=" + t.TempDir()}
		command.Stdin = bytes.NewReader(rendered.Buffer)
		pixels, err := command.Output()
		if err != nil {
			t.Fatal("the pinned Lottie player did not render the fixture in Chromium")
		}
		image, err := png.Decode(bytes.NewReader(pixels))
		if err != nil {
			t.Fatal("Chromium did not produce a valid PNG frame")
		}
		for _, point := range [][2]int{{12, 16}, {47, 16}} {
			r, g, b, a := image.At(point[0], point[1]).RGBA()
			if r != 0 || g != 0x8080 || b != 0xffff || a != 0xffff {
				t.Fatalf("Chromium did not fill the expected Lottie subpath at %v", point)
			}
		}
	})
}
