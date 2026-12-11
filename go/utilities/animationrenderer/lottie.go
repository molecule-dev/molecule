package animationrenderer

import (
	"context"
	"encoding/json"
	"slices"

	"github.com/molecule-dev/molecule/go/utilities/canvasrender"
)

type attributes = map[string]any

func lottie(ctx context.Context, doc Document, size Resolution, fps float64, frames int) ([]byte, error) {
	layers := []attributes{}
	pathVertices := 200_000
	scaleX, scaleY := float64(size.Width)/float64(doc.Width), float64(size.Height)/float64(doc.Height)
	for index := len(doc.Layers) - 1; index >= 0; index-- {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		layer := doc.Layers[index]
		samples := make([]canvasrender.Layer, 0, max(1, frames))
		for frame := range max(1, frames) {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			value, err := snapshotLayer(layer, float64(frame)/fps)
			if err != nil {
				return nil, err
			}
			samples = append(samples, value)
		}
		shapes, err := lottieShapes(samples, &pathVertices)
		if err != nil {
			return nil, err
		}
		transform := staticLottieTransform()
		transform["s"] = constant([]float64{scaleX * 100, scaleY * 100, 100})
		layers = append(layers, attributes{"ty": 4, "ind": len(layers) + 1, "nm": layer.ID,
			"ip": 0, "op": frames, "st": 0, "sr": 1, "ks": transform, "shapes": shapes})
	}
	if doc.Background != "" {
		if _, err := hexColor(doc.Background); err != nil {
			return nil, ErrDocument
		}
		shapes, err := lottieShapes([]canvasrender.Layer{{Kind: "rect", Fill: doc.Background, Width: float64(size.Width), Height: float64(size.Height)}}, &pathVertices)
		if err != nil {
			return nil, err
		}
		layers = append(layers, attributes{"ty": 4, "ind": len(layers) + 1, "nm": "Background",
			"ip": 0, "op": frames, "st": 0, "sr": 1, "ks": staticLottieTransform(), "shapes": shapes})
	}
	result, err := json.Marshal(attributes{"v": "5.12.2", "fr": fps, "ip": 0, "op": frames, "w": size.Width, "h": size.Height,
		"ddd": 0, "nm": "molecule-animation", "assets": []any{}, "layers": layers})
	if err != nil || len(result) > 32<<20 {
		return nil, ErrDocument
	}
	return result, nil
}

func lottieShapes(samples []canvasrender.Layer, pathVertices *int) ([]attributes, error) {
	first := samples[0]
	for _, layer := range samples {
		transform := getTransform(layer)
		if layer.Width < 0 || layer.Height < 0 || layer.Radius < 0 || optional(transform.Opacity, 1) < 0 || optional(transform.Opacity, 1) > 1 ||
			layer.StrokeWidth != nil && *layer.StrokeWidth < 0 {
			return nil, ErrDocument
		}
	}
	shapes := []attributes{}
	switch first.Kind {
	case "group":
		for index := len(first.Children) - 1; index >= 0; index-- {
			children := make([]canvasrender.Layer, 0, len(samples))
			for _, sample := range samples {
				children = append(children, sample.Children[index])
			}
			child, err := lottieShapes(children, pathVertices)
			if err != nil {
				return nil, err
			}
			shapes = append(shapes, child...)
		}
	case "rect", "ellipse":
		shape := attributes{"ty": "rc", "d": 1,
			"p": curve(samples, func(l canvasrender.Layer) []float64 { return []float64{l.X + l.Width/2, l.Y + l.Height/2} }),
			"s": curve(samples, func(l canvasrender.Layer) []float64 { return []float64{l.Width, l.Height} })}
		if first.Kind == "rect" {
			shape["r"] = curve(samples, func(l canvasrender.Layer) []float64 { return []float64{l.Radius} })
		} else {
			shape["ty"] = "el"
		}
		shapes = append(shapes, shape)
	case "line":
		shapes = append(shapes, attributes{"ty": "sh", "d": 1, "ks": linePath(samples)})
	case "path":
		paths, err := lottieSVGPaths(samples, pathVertices)
		if err != nil {
			return nil, err
		}
		shapes = append(shapes, paths...)
	default:
		return nil, ErrDocument
	}
	if first.Kind != "group" {
		for _, paint := range []string{"fill", "stroke"} {
			if paint == "fill" && first.Kind == "line" {
				continue
			}
			style, err := lottiePaint(samples, paint)
			if err != nil {
				return nil, err
			}
			if style != nil {
				shapes = append(shapes, style)
			}
		}
	}
	transform := attributes{"ty": "tr", "a": constant([]float64{0, 0}), "sk": constant(0), "sa": constant(0),
		"p": curve(samples, func(l canvasrender.Layer) []float64 {
			tr := getTransform(l)
			return []float64{tr.X, tr.Y}
		}), "s": curve(samples, func(l canvasrender.Layer) []float64 {
			tr := getTransform(l)
			return []float64{optional(tr.ScaleX, 1) * 100, optional(tr.ScaleY, 1) * 100}
		}), "r": curve(samples, func(l canvasrender.Layer) []float64 { return []float64{getTransform(l).Rotation} }),
		"o": curve(samples, func(l canvasrender.Layer) []float64 { return []float64{optional(getTransform(l).Opacity, 1) * 100} })}
	shapes = append(shapes, transform)
	return []attributes{{"ty": "gr", "it": shapes}}, nil
}

func linePath(samples []canvasrender.Layer) attributes {
	vertices := make([][2][2]float64, len(samples))
	for i, sample := range samples {
		vertices[i] = [2][2]float64{{sample.X1, sample.Y1}, {sample.X2, sample.Y2}}
	}
	path := func(points [2][2]float64) attributes {
		return attributes{"i": [2][2]float64{}, "o": [2][2]float64{}, "v": points, "c": false}
	}
	if !slices.ContainsFunc(vertices, func(current [2][2]float64) bool { return current != vertices[0] }) {
		return constant(path(vertices[0]))
	}
	keyframes := make([]attributes, 0, len(vertices))
	for i, points := range vertices {
		var end any
		if i+1 < len(vertices) {
			end = []attributes{path(vertices[i+1])}
		}
		keyframes = append(keyframes, linearKeyframe(i, []attributes{path(points)}, end))
	}
	return attributes{"a": 1, "k": keyframes}
}

func lottiePaint(samples []canvasrender.Layer, field string) (attributes, error) {
	color := func(l canvasrender.Layer) string {
		if field == "stroke" {
			return l.Stroke
		}
		return l.Fill
	}
	if !slices.ContainsFunc(samples, func(l canvasrender.Layer) bool { return color(l) != "" && color(l) != "none" }) {
		return nil, nil
	}
	colors, opacities := make([][]float64, 0, len(samples)), make([][]float64, 0, len(samples))
	for _, layer := range samples {
		value := color(layer)
		if value == "" || value == "none" || value == "transparent" {
			colors, opacities = append(colors, []float64{0, 0, 0, 1}), append(opacities, []float64{0})
			continue
		}
		channels, err := hexColor(value)
		if err != nil {
			return nil, err
		}
		alpha := 100.0
		if len(channels) == 4 {
			alpha = float64(channels[3]) * 100 / 255
		}
		colors = append(colors, []float64{float64(channels[0]) / 255, float64(channels[1]) / 255, float64(channels[2]) / 255, 1})
		opacities = append(opacities, []float64{alpha})
	}
	paint := attributes{"ty": "fl", "c": values(colors), "o": values(opacities), "r": 1}
	if field == "stroke" {
		paint["ty"], paint["lc"], paint["lj"] = "st", 2, 2
		paint["w"] = curve(samples, func(l canvasrender.Layer) []float64 { return []float64{optional(l.StrokeWidth, 1)} })
	}
	return paint, nil
}

func getTransform(layer canvasrender.Layer) canvasrender.Transform {
	if layer.Transform != nil {
		return *layer.Transform
	}
	transform := canvasrender.Transform{ScaleX: layer.ScaleX, ScaleY: layer.ScaleY, Opacity: layer.Opacity, Rotation: layer.Rotation}
	if layer.Kind == "group" {
		transform.X, transform.Y = layer.X, layer.Y
	}
	return transform
}

func optional(value *float64, fallback float64) float64 {
	if value == nil {
		return fallback
	}
	return *value
}

func staticLottieTransform() attributes {
	return attributes{"a": constant([]float64{0, 0, 0}), "p": constant([]float64{0, 0, 0}),
		"o": constant(100), "r": constant(0), "s": constant([]float64{100, 100, 100})}
}

func constant(value any) attributes { return attributes{"a": 0, "k": value} }

func curve(samples []canvasrender.Layer, value func(canvasrender.Layer) []float64) attributes {
	sequence := make([][]float64, 0, len(samples))
	for _, sample := range samples {
		sequence = append(sequence, value(sample))
	}
	return values(sequence)
}

func values(samples [][]float64) attributes {
	if !slices.ContainsFunc(samples, func(sample []float64) bool { return !slices.Equal(samples[0], sample) }) {
		if len(samples[0]) == 1 {
			return constant(samples[0][0])
		}
		return constant(samples[0])
	}
	keys := make([]attributes, 0, len(samples))
	for index, sample := range samples {
		var end any
		if index+1 < len(samples) {
			end = samples[index+1]
		}
		keys = append(keys, linearKeyframe(index, sample, end))
	}
	return attributes{"a": 1, "k": keys}
}

func linearKeyframe(frame int, start, end any) attributes {
	key := attributes{"t": frame, "s": start}
	if end != nil {
		key["e"] = end
		key["i"] = attributes{"x": []float64{1}, "y": []float64{1}}
		key["o"] = attributes{"x": []float64{0}, "y": []float64{0}}
	}
	return key
}
