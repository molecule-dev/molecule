// Package canvasrender serializes a bounded vector scene or renders it with application bonds.
package canvasrender

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/xml"
	"errors"
	"fmt"
	"image"
	"image/draw"
	_ "image/jpeg"
	"image/png"
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/pdf"
	"github.com/molecule-dev/molecule/go/core/screenshots"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/screenshotwire"
)

type Format string

const (
	SVG Format = "svg"
	PNG Format = "png"
	PDF Format = "pdf"

	PNGContentType = "image/png"
	SVGContentType = "image/svg+xml"
	PDFContentType = "application/pdf"
)

var (
	ErrDocument = errors.New("canvas render: invalid document")
	ErrImage    = errors.New("canvas render: invalid or unapproved image")
	ErrRender   = errors.New("canvas render: could not render the requested format")
)

type Transform struct {
	X        float64  `json:"x,omitempty"`
	Y        float64  `json:"y,omitempty"`
	Rotation float64  `json:"rotation,omitempty"`
	ScaleX   *float64 `json:"scaleX,omitempty"`
	ScaleY   *float64 `json:"scaleY,omitempty"`
	Opacity  *float64 `json:"opacity,omitempty"`
}

type Layer struct {
	Kind        string     `json:"kind"`
	X           float64    `json:"x,omitempty"`
	Y           float64    `json:"y,omitempty"`
	Width       float64    `json:"width,omitempty"`
	Height      float64    `json:"height,omitempty"`
	X1          float64    `json:"x1,omitempty"`
	Y1          float64    `json:"y1,omitempty"`
	X2          float64    `json:"x2,omitempty"`
	Y2          float64    `json:"y2,omitempty"`
	Radius      float64    `json:"radius,omitempty"`
	Rotation    float64    `json:"rotation,omitempty"`
	ScaleX      *float64   `json:"scaleX,omitempty"`
	ScaleY      *float64   `json:"scaleY,omitempty"`
	Opacity     *float64   `json:"opacity,omitempty"`
	Transform   *Transform `json:"transform,omitempty"`
	Fill        string     `json:"fill,omitempty"`
	Stroke      string     `json:"stroke,omitempty"`
	StrokeWidth *float64   `json:"strokeWidth,omitempty"`
	D           string     `json:"d,omitempty"`
	Text        string     `json:"text,omitempty"`
	FontFamily  string     `json:"fontFamily,omitempty"`
	FontSize    float64    `json:"fontSize,omitempty"`
	FontWeight  any        `json:"fontWeight,omitempty"`
	Italic      bool       `json:"italic,omitempty"`
	Align       string     `json:"align,omitempty"`
	Baseline    string     `json:"baseline,omitempty"`
	Src         string     `json:"src,omitempty"`
	Data        string     `json:"data,omitempty"`
	Buffer      []byte     `json:"buffer,omitempty"`
	MIMEType    string     `json:"mimeType,omitempty"`
	Children    []Layer    `json:"children,omitempty"`
}

type Document struct {
	Width      float64 `json:"width"`
	Height     float64 `json:"height"`
	Background string  `json:"background,omitempty"`
	Layers     []Layer `json:"layers"`
}

type Options struct {
	Format Format  `json:"format"`
	Width  float64 `json:"width,omitempty"`
	Height float64 `json:"height,omitempty"`
	DPI    float64 `json:"dpi,omitempty"`
}

type Result struct {
	Buffer      []byte
	ContentType string
	Extension   string
}

type Config struct {
	Registry     *bond.Registry
	Screenshots  screenshots.Provider
	PDF          pdf.Provider
	ResolveImage func(context.Context, string) ([]byte, error)
}

type Renderer struct{ config Config }

func New(config Config) *Renderer { return &Renderer{config} }

func (r *Renderer) Render(ctx context.Context, doc Document, options Options) (Result, error) {
	if !bounded(doc.Width, 1, 8192) || !bounded(doc.Height, 1, 8192) || doc.Layers == nil {
		return Result{}, ErrDocument
	}
	width, height := options.Width, options.Height
	if width == 0 {
		width = doc.Width
	}
	if height == 0 {
		height = doc.Height
	}
	if !bounded(width, 1, 8192) || !bounded(height, 1, 8192) {
		return Result{}, ErrDocument
	}
	if options.Format != PNG && options.Format != PDF && options.Format != SVG {
		return Result{}, ErrDocument
	}
	if options.Format == PNG {
		return r.renderPNG(ctx, doc, width, height, options.DPI)
	}
	contents, err := r.svg(ctx, doc, width, height, false)
	if err != nil {
		return Result{}, err
	}
	switch options.Format {
	case SVG:
		return Result{contents, SVGContentType, string(SVG)}, nil
	case PDF:
		provider := r.config.PDF
		if provider == nil {
			provider, err = pdf.GetProvider(r.config.Registry)
			if errors.Is(err, pdf.ErrUnbonded) {
				return Result{portablePDF(doc, contents, width, height), PDFContentType, string(PDF)}, nil
			}
			if err != nil {
				return Result{}, err
			}
		}
		result, err := provider.FromHTML(ctx, htmlPage(contents, width, height), &pdf.Options{
			Width: number(width) + "px", Height: number(height) + "px", PrintBackground: true,
			Margin: &pdf.Margin{Top: "0px", Right: "0px", Bottom: "0px", Left: "0px"}})
		if err != nil {
			return Result{}, renderError(ctx)
		}
		if !bytes.HasPrefix(result, []byte("%PDF-")) {
			return Result{}, ErrRender
		}
		return Result{result, PDFContentType, string(PDF)}, nil
	}
	return Result{}, ErrDocument
}

func (r *Renderer) renderPNG(ctx context.Context, doc Document, width, height, dpi float64) (Result, error) {
	if dpi == 0 {
		dpi = 1
	}
	if !bounded(dpi, .25, 4) {
		return Result{}, ErrDocument
	}
	widthPixels := max(1, int(math.Round(width*dpi)))
	heightPixels := max(1, int(math.Round(height*dpi)))
	scale := math.Ceil(float64(max(widthPixels, heightPixels)) / screenshotwire.MaxViewport)
	if widthPixels*heightPixels > 16<<20 || scale > 3 {
		return Result{}, ErrDocument
	}
	// Use a supported viewport for even the smallest outputs and trim any overscan.
	width, height = float64(widthPixels)/scale, float64(heightPixels)/scale
	viewportWidth := max(screenshotwire.MinViewport, int(math.Ceil(width)))
	viewportHeight := max(screenshotwire.MinViewport, int(math.Ceil(height)))
	contents, err := r.svg(ctx, doc, width, height, true)
	if err != nil {
		return Result{}, err
	}
	provider := r.config.Screenshots
	if provider == nil {
		provider, err = screenshots.GetProvider(r.config.Registry)
		if err != nil {
			return Result{}, err
		}
	}
	result, err := provider.Capture(ctx, screenshots.Source{HTML: htmlPage(contents, width, height)},
		&screenshots.Options{Format: screenshots.PNG, Width: viewportWidth, Height: viewportHeight, Scale: scale,
			TransparentBackground: true})
	if err != nil {
		return Result{}, renderError(ctx)
	}
	capturedWidth, capturedHeight, actual, err := screenshotwire.ImageDimensions(result)
	if err != nil || actual != screenshots.PNG || capturedWidth < widthPixels || capturedHeight < heightPixels {
		return Result{}, ErrRender
	}
	if capturedWidth != widthPixels || capturedHeight != heightPixels {
		captured, err := png.Decode(bytes.NewReader(result))
		if err != nil {
			return Result{}, ErrRender
		}
		cropped := image.NewNRGBA(image.Rect(0, 0, widthPixels, heightPixels))
		draw.Draw(cropped, cropped.Bounds(), captured, captured.Bounds().Min, draw.Src)
		var output bytes.Buffer
		if err := png.Encode(&output, cropped); err != nil {
			return Result{}, ErrRender
		}
		result = output.Bytes()
	}
	return Result{result, PNGContentType, string(PNG)}, nil
}

func renderError(ctx context.Context) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return ErrRender
}

func bounded(value, minimum, maximum float64) bool { return value >= minimum && value <= maximum }
func number(value float64) string                  { return strconv.FormatFloat(value, 'f', -1, 64) }

func svgNumber(value float64) string {
	if value == 0 {
		return "0"
	}
	positive := math.Abs(value)
	scaled := positive * 10000
	whole, fraction := math.Modf(scaled)
	// Use the unrounded multiplication error at a tie to match toFixed(4).
	if fraction > .5 || fraction == .5 && math.FMA(positive, 10000, -scaled) >= 0 {
		whole++
	}
	result := strconv.FormatFloat(math.Copysign(whole/10000, value), 'f', 4, 64)
	return strings.TrimRight(strings.TrimRight(result, "0"), ".")
}

func htmlPage(svg []byte, width, height float64) string {
	return fmt.Sprintf(`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>@page{size:%spx %spx;margin:0}html,body{margin:0;padding:0;overflow:hidden}svg{display:block}</style>`, number(width), number(height)) + string(svg)
}

func attribute(name, value string) xml.Attr {
	return xml.Attr{Name: xml.Name{Local: name}, Value: value}
}

type documentBuffer struct{ bytes.Buffer }

func (buffer *documentBuffer) Write(data []byte) (int, error) {
	if len(data) > (8<<20)-buffer.Len() {
		return 0, ErrDocument
	}
	return buffer.Buffer.Write(data)
}

type svgScene struct {
	raster bool
	number func(float64) string
	layers int
}

func (r *Renderer) svg(ctx context.Context, doc Document, width, height float64, raster bool) ([]byte, error) {
	var output documentBuffer
	encoder := xml.NewEncoder(&output)
	formatNumber := svgNumber
	if raster {
		formatNumber = number
	}
	root := xml.StartElement{Name: xml.Name{Local: "svg"}, Attr: []xml.Attr{attribute("xmlns", "http://www.w3.org/2000/svg"),
		attribute("width", formatNumber(width)), attribute("height", formatNumber(height)),
		attribute("viewBox", "0 0 "+formatNumber(doc.Width)+" "+formatNumber(doc.Height))}}
	if raster {
		root.Attr = append(root.Attr, attribute("preserveAspectRatio", "none"))
	}
	if err := encoder.EncodeToken(root); err != nil {
		return nil, ErrDocument
	}
	scene := svgScene{raster: raster, number: formatNumber}
	if doc.Background != "" {
		layer := Layer{Kind: "rect", Width: doc.Width, Height: doc.Height, Fill: doc.Background}
		if err := r.layer(ctx, encoder, &scene, layer, 0, 1); err != nil {
			return nil, err
		}
	}
	for _, layer := range doc.Layers {
		if err := r.layer(ctx, encoder, &scene, layer, 0, 1); err != nil {
			return nil, err
		}
		if output.Len() > 8<<20 {
			return nil, ErrDocument
		}
	}
	if encoder.EncodeToken(root.End()) != nil || encoder.Flush() != nil || output.Len() > 8<<20 {
		return nil, ErrDocument
	}
	return output.Bytes(), nil
}

var paint = regexp.MustCompile(`^(?:#[0-9a-fA-F]{3,8}|[a-zA-Z]+|(?:rgb|rgba|hsl|hsla)\([0-9.,%+ /-]+\))$`)
var pathData = regexp.MustCompile(`^[MmZzLlHhVvCcSsQqTtAa0-9eE+., \t\r\n-]+$`)
var fontWeight = regexp.MustCompile(`^(normal|bold|bolder|lighter|[1-9]00)$`)

func (r *Renderer) layer(ctx context.Context, encoder *xml.Encoder, scene *svgScene, layer Layer, depth int, opacity float64) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	scene.layers++
	if depth > 32 || scene.layers > 4096 || len(layer.Fill) > 120 || len(layer.Stroke) > 120 ||
		layer.Fill != "" && !paint.MatchString(layer.Fill) || layer.Stroke != "" && !paint.MatchString(layer.Stroke) {
		return ErrDocument
	}
	for _, value := range []float64{layer.X, layer.Y, layer.X1, layer.Y1, layer.X2, layer.Y2, layer.Radius, layer.Width, layer.Height, layer.FontSize} {
		if !bounded(value, -1e6, 1e6) {
			return ErrDocument
		}
	}
	if layer.Width < 0 || layer.Height < 0 || layer.Radius < 0 || layer.FontSize < 0 {
		return ErrDocument
	}
	name := layer.Kind
	attrs := []xml.Attr{}
	add := func(key, value string) { attrs = append(attrs, attribute(key, value)) }
	coord := func(key string, value float64) { add(key, scene.number(value)) }
	switch layer.Kind {
	case "rect", "image":
		if scene.raster && layer.Kind == "rect" && layer.Radius > 0 {
			name = "polygon"
			add("points", rasterRectanglePoints(layer, scene.number))
			break
		}
		coord("x", layer.X)
		coord("y", layer.Y)
		coord("width", layer.Width)
		coord("height", layer.Height)
		if layer.Kind == "rect" && layer.Radius > 0 {
			coord("rx", layer.Radius)
			coord("ry", layer.Radius)
		}
		if layer.Kind == "image" {
			source, err := r.image(ctx, layer)
			if err != nil {
				return err
			}
			add("href", source)
			if scene.raster {
				add("preserveAspectRatio", "none")
			}
		}
	case "ellipse":
		coord("cx", layer.X+layer.Width/2)
		coord("cy", layer.Y+layer.Height/2)
		coord("rx", layer.Width/2)
		coord("ry", layer.Height/2)
	case "line":
		coord("x1", layer.X1)
		coord("x2", layer.X2)
		coord("y1", layer.Y1)
		coord("y2", layer.Y2)
	case "path":
		if len(layer.D) > 128<<10 || (layer.D != "" && !pathData.MatchString(layer.D)) {
			return ErrDocument
		}
		add("d", layer.D)
	case "text":
		if len(layer.Text) > 512<<10 || len(layer.FontFamily) > 128 {
			return ErrDocument
		}
		coord("x", layer.X)
		coord("y", layer.Y)
		font, size := layer.FontFamily, layer.FontSize
		if font == "" {
			font = "sans-serif"
		}
		if size == 0 {
			size = 16
		}
		add("font-family", font)
		coord("font-size", size)
		weight := "normal"
		if layer.FontWeight != nil {
			weight = fmt.Sprint(layer.FontWeight)
			if !fontWeight.MatchString(weight) {
				return ErrDocument
			}
		}
		add("font-weight", weight)
		if layer.Italic {
			add("font-style", "italic")
		}
		anchor := map[string]string{"center": "middle", "right": "end"}[layer.Align]
		if scene.raster && layer.Align == "end" {
			anchor = "end"
		}
		if anchor == "" {
			anchor = "start"
		}
		baseline := map[string]string{"top": "hanging", "middle": "middle", "bottom": "text-after-edge"}[layer.Baseline]
		if scene.raster && (layer.Baseline == "hanging" || layer.Baseline == "ideographic") {
			baseline = layer.Baseline
		}
		if baseline == "" {
			baseline = "alphabetic"
		}
		add("text-anchor", anchor)
		add("dominant-baseline", baseline)
	case "group":
		name = "g"
	default:
		return ErrDocument
	}
	if layer.Kind != "image" && layer.Kind != "group" {
		fill := layer.Fill
		if layer.Kind == "line" || fill == "" {
			fill = "none"
			if layer.Kind == "text" && (!scene.raster || layer.Stroke == "") {
				fill = "#000000"
			}
		}
		add("fill", fill)
		if layer.Stroke != "" {
			width := 1.0
			if layer.StrokeWidth != nil {
				width = *layer.StrokeWidth
			}
			if !bounded(width, 0, 8192) {
				return ErrDocument
			}
			add("stroke", layer.Stroke)
			coord("stroke-width", width)
		}
	}
	style := layerTransform(layer)
	transform, err := transforms(style, scene.number)
	if err != nil {
		return err
	}
	attrs = append(attrs, transform...)
	if style.Opacity != nil {
		opacity = *style.Opacity
	}
	// Canvas globalAlpha is inherited until a layer overrides it. Unlike SVG
	// group opacity, it applies independently to each fill and stroke operation.
	if scene.raster && opacity != 1 {
		switch layer.Kind {
		case "image":
			coord("opacity", opacity)
		case "group":
		default:
			coord("fill-opacity", opacity)
			coord("stroke-opacity", opacity)
		}
	} else if !scene.raster && style.Opacity != nil && opacity != 1 {
		coord("opacity", opacity)
	}
	tag := xml.StartElement{Name: xml.Name{Local: name}, Attr: attrs}
	if err := encoder.EncodeToken(tag); err != nil {
		return ErrDocument
	}
	if layer.Kind == "group" {
		for _, child := range layer.Children {
			if err := r.layer(ctx, encoder, scene, child, depth+1, opacity); err != nil {
				return err
			}
		}
	}
	if layer.Kind == "text" && encoder.EncodeToken(xml.CharData(layer.Text)) != nil {
		return ErrDocument
	}
	if encoder.EncodeToken(tag.End()) != nil {
		return ErrDocument
	}
	return nil
}

func layerTransform(layer Layer) Transform {
	if layer.Transform != nil {
		return *layer.Transform
	}
	return Transform{X: layer.X, Y: layer.Y, Rotation: layer.Rotation, ScaleX: layer.ScaleX, ScaleY: layer.ScaleY, Opacity: layer.Opacity}
}

func transforms(style Transform, formatNumber func(float64) string) ([]xml.Attr, error) {
	if !bounded(style.X, -1e6, 1e6) || !bounded(style.Y, -1e6, 1e6) || !bounded(style.Rotation, -36000, 36000) {
		return nil, ErrDocument
	}
	segments := []string{}
	if style.X != 0 || style.Y != 0 {
		segments = append(segments, "translate("+formatNumber(style.X)+","+formatNumber(style.Y)+")")
	}
	if style.Rotation != 0 {
		segments = append(segments, "rotate("+formatNumber(style.Rotation)+")")
	}
	sx, sy := 1.0, 1.0
	if style.ScaleX != nil {
		sx = *style.ScaleX
	}
	if style.ScaleY != nil {
		sy = *style.ScaleY
	}
	if !bounded(sx, -1000, 1000) || !bounded(sy, -1000, 1000) {
		return nil, ErrDocument
	}
	if style.ScaleX != nil || style.ScaleY != nil {
		segments = append(segments, "scale("+formatNumber(sx)+","+formatNumber(sy)+")")
	}
	attrs := []xml.Attr{}
	if len(segments) != 0 {
		attrs = append(attrs, attribute("transform", strings.Join(segments, " ")))
	}
	if style.Opacity != nil && !bounded(*style.Opacity, 0, 1) {
		return nil, ErrDocument
	}
	return attrs, nil
}

func rasterRectanglePoints(layer Layer, formatNumber func(float64) string) string {
	left, top := layer.X, layer.Y
	right, bottom := left+layer.Width, top+layer.Height
	radius := min(layer.Radius, layer.Width/2, layer.Height/2)
	vertices := [][2]float64{
		{left + radius, top}, {right - radius, top},
		{right, top + radius}, {right, bottom - radius},
		{right - radius, bottom}, {left + radius, bottom},
		{left, bottom - radius}, {left, top + radius},
	}
	points := make([]string, len(vertices))
	for i, vertex := range vertices {
		points[i] = formatNumber(vertex[0]) + "," + formatNumber(vertex[1])
	}
	return strings.Join(points, " ")
}

func (r *Renderer) image(ctx context.Context, layer Layer) (string, error) {
	count := 0
	var data []byte
	declaredType := layer.MIMEType
	if layer.Src != "" {
		count++
		if r.config.ResolveImage == nil || len(layer.Src) > 4096 {
			return "", ErrImage
		}
		var err error
		data, err = r.config.ResolveImage(ctx, layer.Src)
		if err != nil {
			return "", ErrImage
		}
	}
	if layer.Data != "" {
		count++
		raw := layer.Data
		if !strings.HasPrefix(raw, "data:") {
			raw = "data:" + raw
		}
		header, encoded, ok := strings.Cut(raw, ",")
		if !ok || len(encoded) > 4<<20 || header != "data:image/png;base64" && header != "data:image/jpeg;base64" {
			return "", ErrImage
		}
		declaredType = strings.TrimSuffix(strings.TrimPrefix(header, "data:"), ";base64")
		var err error
		data, err = base64.StdEncoding.Strict().DecodeString(encoded)
		if err != nil {
			return "", ErrImage
		}
	}
	if layer.Buffer != nil {
		count++
		data = layer.Buffer
	}
	if count != 1 || len(data) == 0 || len(data) > 3<<20 {
		return "", ErrImage
	}
	info, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || format != "png" && format != "jpeg" || info.Width < 1 || info.Height < 1 ||
		info.Width > 8192 || info.Height > 8192 || info.Width*info.Height > 16<<20 ||
		declaredType != "" && declaredType != "image/"+format {
		return "", ErrImage
	}
	return "data:image/" + format + ";base64," + base64.StdEncoding.EncodeToString(data), nil
}
