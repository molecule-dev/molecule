package jimp

import (
	"context"
	"encoding/hex"
	"image"
	"image/color"
	"image/draw"
	"math"
	"strings"

	bondimage "github.com/molecule-dev/molecule/go/core/image"
	"golang.org/x/image/colornames"
	resample "golang.org/x/image/draw"
	"golang.org/x/image/math/f64"
)

func (p *Provider) Resize(ctx context.Context, input []byte, options bondimage.ResizeOptions) ([]byte, error) {
	if options.Width < 0 || options.Height < 0 || options.Width > maxDimension || options.Height > maxDimension {
		return nil, bondimage.ErrInput
	}
	if options.Fit == "" {
		options.Fit = bondimage.Fill
	}
	switch options.Fit {
	case bondimage.Cover, bondimage.Contain, bondimage.Fill, bondimage.Inside, bondimage.Outside:
	default:
		return nil, bondimage.ErrInput
	}
	background, err := parseColor(options.Background)
	if err != nil {
		return nil, err
	}
	pixels, format, err := decode(ctx, input)
	if err != nil {
		return nil, err
	}
	if options.Width == 0 && options.Height == 0 {
		return encode(ctx, pixels, outputFormat(format), 0)
	}
	box, scaled, source, err := geometry(pixels.Bounds(), options)
	if err != nil {
		return nil, err
	}
	if options.Fit == bondimage.Fill {
		result, err := resizeJimp(ctx, pixels, box.Dx(), box.Dy())
		if err != nil {
			return nil, err
		}
		return encode(ctx, result, outputFormat(format), 0)
	}
	result := image.NewNRGBA(box)
	if options.Fit == bondimage.Contain {
		draw.Draw(result, box, image.NewUniform(background), image.Point{}, draw.Src)
	}
	resample.CatmullRom.Scale(result, scaled, pixels, source, draw.Over, nil)
	return encode(ctx, result, outputFormat(format), 0)
}

func geometry(source image.Rectangle, options bondimage.ResizeOptions) (box, scaled, from image.Rectangle, err error) {
	width, height := source.Dx(), source.Dy()
	wantedWidth, wantedHeight := options.Width, options.Height
	var xScale, yScale float64
	switch {
	case wantedWidth == 0:
		yScale = float64(wantedHeight) / float64(height)
		xScale = yScale
	case wantedHeight == 0:
		xScale = float64(wantedWidth) / float64(width)
		yScale = xScale
	default:
		xScale, yScale = float64(wantedWidth)/float64(width), float64(wantedHeight)/float64(height)
	}
	var drawWidth, drawHeight int
	from = source
	if options.Fit == bondimage.Fill {
		if options.WithoutEnlargement {
			xScale, yScale = min(xScale, 1), min(yScale, 1)
		}
		drawWidth, drawHeight = scaledDimension(width, xScale), scaledDimension(height, yScale)
	} else {
		scale := min(xScale, yScale)
		if options.Fit == bondimage.Outside || options.Fit == bondimage.Cover {
			scale = max(xScale, yScale)
		}
		if options.WithoutEnlargement {
			scale = min(scale, 1)
		}
		drawWidth, drawHeight = scaledDimension(width, scale), scaledDimension(height, scale)
		if options.Fit == bondimage.Cover && wantedWidth > 0 && wantedHeight > 0 {
			drawWidth, drawHeight = min(drawWidth, wantedWidth), min(drawHeight, wantedHeight)
			cropWidth := min(width, max(1, int(math.Round(float64(drawWidth)/scale))))
			cropHeight := min(height, max(1, int(math.Round(float64(drawHeight)/scale))))
			left, top := (width-cropWidth)/2, (height-cropHeight)/2
			from = image.Rect(left, top, left+cropWidth, top+cropHeight).Add(source.Min)
		}
	}
	boxWidth, boxHeight := drawWidth, drawHeight
	if options.Fit == bondimage.Contain && wantedWidth > 0 && wantedHeight > 0 {
		boxWidth, boxHeight = wantedWidth, wantedHeight
	}
	if !dimensions(boxWidth, boxHeight) || !dimensions(drawWidth, drawHeight) {
		return box, scaled, from, bondimage.ErrInput
	}
	left, top := (boxWidth-drawWidth)/2, (boxHeight-drawHeight)/2
	return image.Rect(0, 0, boxWidth, boxHeight), image.Rect(left, top, left+drawWidth, top+drawHeight), from, nil
}

func scaledDimension(size int, ratio float64) int {
	return max(1, int(math.Round(float64(size)*ratio)))
}

func rotate(ctx context.Context, source image.Image, angle float64, background color.Color) (image.Image, error) {
	bounds := source.Bounds()
	w, h := float64(bounds.Dx()), float64(bounds.Dy())
	sine, cosine := math.Sincos(math.Mod(angle, 360) * math.Pi / 180)
	width := int(math.Ceil(w*math.Abs(cosine) + h*math.Abs(sine) - 1e-8))
	height := int(math.Ceil(w*math.Abs(sine) + h*math.Abs(cosine) - 1e-8))
	if !dimensions(width, height) {
		return nil, bondimage.ErrInput
	}
	centerX, centerY := float64(bounds.Min.X)+w/2, float64(bounds.Min.Y)+h/2
	transform := f64.Aff3{cosine, -sine, float64(width)/2 - cosine*centerX + sine*centerY,
		sine, cosine, float64(height)/2 - sine*centerX - cosine*centerY}
	result := image.NewNRGBA(image.Rect(0, 0, width, height))
	draw.Draw(result, result.Bounds(), image.NewUniform(background), image.Point{}, draw.Src)
	resample.BiLinear.Transform(result, transform, source, bounds, draw.Over, nil)
	return result, ctx.Err()
}

func rotateJimp(ctx context.Context, source image.Image, angle float64) (image.Image, error) {
	angle = math.Mod(angle, 360)
	switch angle {
	case 0:
		return source, ctx.Err()
	case 90, -270:
		return orient(ctx, source, 6)
	case -90, 270:
		return orient(ctx, source, 8)
	case 180, -180:
		return orient(ctx, source, 3)
	}
	bounds := source.Bounds()
	sine, cosine := math.Sincos(-angle * math.Pi / 180)
	width := int(math.Ceil(math.Abs(float64(bounds.Dx())*cosine)+math.Abs(float64(bounds.Dy())*sine))) + 1
	height := int(math.Ceil(math.Abs(float64(bounds.Dx())*sine)+math.Abs(float64(bounds.Dy())*cosine))) + 1
	width, height = width+width%2, height+height%2
	if !dimensions(width, height) {
		return rotate(ctx, source, angle, color.Transparent)
	}
	// The reference rotates an image centered on a square, then crops its output.
	side := max(width, height, bounds.Dx(), bounds.Dy())
	left, top := (side-bounds.Dx()+1)/2, (side-bounds.Dy()+1)/2
	cropX, cropY := (side-width+1)/2, (side-height+1)/2
	center := float64(side) / 2
	result := image.NewNRGBA(image.Rect(0, 0, width, height))
	for y := range height {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		dy := float64(y+cropY+1) - center
		for x := range width {
			dx := float64(x+cropX+1) - center
			sourceX := cosine*dx - sine*dy + center + 0.5
			sourceY := cosine*dy + sine*dx + center + 0.5
			if sourceX < 0 || sourceX >= float64(side) || sourceY < 0 || sourceY >= float64(side) {
				continue
			}
			point := image.Pt(int(sourceX)-left, int(sourceY)-top).Add(bounds.Min)
			if point.In(bounds) {
				pixel := color.NRGBAModel.Convert(source.At(point.X, point.Y)).(color.NRGBA)
				if pixel.A != 0 {
					result.SetNRGBA(x, y, pixel)
				}
			}
		}
	}
	return result, nil
}

func parseColor(raw string) (color.Color, error) {
	value := strings.ToLower(strings.TrimSpace(raw))
	if value == "" || value == "transparent" {
		return color.NRGBA{}, nil
	}
	if found, ok := colornames.Map[value]; ok {
		return found, nil
	}
	if value, ok := strings.CutPrefix(value, "#"); ok {
		if len(value) == 3 || len(value) == 4 {
			var full strings.Builder
			for _, c := range value {
				full.WriteRune(c)
				full.WriteRune(c)
			}
			value = full.String()
		}
		if len(value) == 6 || len(value) == 8 {
			n, err := hex.DecodeString(value)
			if err == nil {
				alpha := uint8(255)
				if len(n) == 4 {
					alpha = n[3]
				}
				return color.NRGBA{R: n[0], G: n[1], B: n[2], A: alpha}, nil
			}
		}
	}
	return nil, bondimage.ErrInput
}
