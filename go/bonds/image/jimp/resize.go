package jimp

import (
	"context"
	"image"
	"image/color"
	"math"
)

type sampleRange struct{ start, end float64 }

type resizeAxis struct {
	source, target int
	step           float64
}

func newResizeAxis(source, target int) resizeAxis {
	return resizeAxis{source: source, target: target, step: float64(source) / float64(target)}
}

func (a resizeAxis) samples(index int) sampleRange {
	position := float64(index) * a.step
	if a.source < a.target {
		position = min(max(0, position-1.0/3), float64(a.source-1))
		return sampleRange{start: position, end: position}
	}
	return sampleRange{start: position, end: min(float64(a.source), position+a.step)}
}

type rgbaSample [4]float32

func interpolate(first, second rgbaSample, fraction float64) rgbaSample {
	var result rgbaSample
	for channel := range result {
		result[channel] = float32(float64(first[channel])*(1-fraction) + float64(second[channel])*fraction)
	}
	return result
}

func (result *rgbaSample) accumulate(pixel rgbaSample, weight float64) float64 {
	alpha := float64(pixel[3])
	if alpha != 0 {
		for channel := range 3 {
			result[channel] = float32(float64(result[channel]) + float64(pixel[channel])*weight)
		}
		result[3] = float32(float64(result[3]) + alpha*weight)
		return weight
	}
	return 0
}

func (result *rgbaSample) average(visibleWeight, totalWeight float64) {
	if visibleWeight > 0 {
		for channel := range 3 {
			result[channel] = float32(float64(result[channel]) / visibleWeight)
		}
	}
	result[3] = float32(float64(result[3]) / totalWeight)
}

func fromPixel(source image.Image, x, y int) rgbaSample {
	pixel := color.NRGBAModel.Convert(source.At(x, y)).(color.NRGBA)
	return rgbaSample{float32(pixel.R), float32(pixel.G), float32(pixel.B), float32(pixel.A)}
}

// resizeJimp uses Jimp's separable resize filter. Enlarged axes interpolate
// around the first sample and reduced axes average overlapping source pixels.
// Two reusable source rows keep the working set independent of input height.
func resizeJimp(ctx context.Context, source image.Image, width, height int) (*image.NRGBA, error) {
	bounds := source.Bounds()
	xAxis, yAxis := newResizeAxis(bounds.Dx(), width), newResizeAxis(bounds.Dy(), height)
	result := image.NewNRGBA(image.Rect(0, 0, width, height))
	var rows [2][]rgbaSample
	rowIndices := [2]int{-1, -1}
	for index := range rows {
		rows[index] = make([]rgbaSample, width)
	}
	rowAt := func(y int) []rgbaSample {
		slot := y % len(rows)
		if rowIndices[slot] != y {
			rowIndices[slot] = y
			resizeJimpRow(source, bounds, y, xAxis, rows[slot])
		}
		return rows[slot]
	}
	averaged := make([]rgbaSample, width)
	weights := make([]float64, width)
	for y := range height {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if yAxis.source == yAxis.target {
			writeJimpRow(result, y, rowAt(y), false)
			continue
		}
		span := yAxis.samples(y)
		first := int(span.start)
		if yAxis.source < yAxis.target {
			before, after := rowAt(first), rowAt(min(first+1, yAxis.source-1))
			for x := range averaged {
				averaged[x] = interpolate(before[x], after[x], span.start-float64(first))
			}
		} else {
			clear(averaged)
			clear(weights)
			for srcY := first; float64(srcY) < span.end; srcY++ {
				if err := ctx.Err(); err != nil {
					return nil, err
				}
				weight := min(span.end, float64(srcY+1)) - max(span.start, float64(srcY))
				for x, pixel := range rowAt(srcY) {
					weights[x] += averaged[x].accumulate(pixel, weight)
				}
			}
			for x := range averaged {
				averaged[x].average(weights[x], yAxis.step)
			}
		}
		writeJimpRow(result, y, averaged, true)
	}
	return result, nil
}

func resizeJimpRow(source image.Image, bounds image.Rectangle, y int, axis resizeAxis, output []rgbaSample) {
	y += bounds.Min.Y
	for x := range output {
		span := axis.samples(x)
		first := int(span.start)
		if axis.source == axis.target {
			output[x] = fromPixel(source, bounds.Min.X+x, y)
		} else if axis.source < axis.target {
			before, after := fromPixel(source, bounds.Min.X+first, y), fromPixel(source, bounds.Min.X+min(first+1, axis.source-1), y)
			output[x] = interpolate(before, after, span.start-float64(first))
		} else {
			var sample rgbaSample
			var visibleWeight float64
			for srcX := first; float64(srcX) < span.end; srcX++ {
				weight := min(span.end, float64(srcX+1)) - max(span.start, float64(srcX))
				visibleWeight += sample.accumulate(fromPixel(source, bounds.Min.X+srcX, y), weight)
			}
			sample.average(visibleWeight, axis.step)
			output[x] = sample
		}
	}
}

func writeJimpRow(output *image.NRGBA, y int, samples []rgbaSample, round bool) {
	row := output.Pix[y*output.Stride:]
	for x, pixel := range samples {
		for channel, value := range pixel {
			component := float64(value)
			if round {
				component = math.Round(component)
			}
			row[x*4+channel] = byte(min(255, max(0, component)))
		}
	}
}
