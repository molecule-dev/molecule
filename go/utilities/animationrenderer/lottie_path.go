package animationrenderer

import (
	"bytes"
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/go-pdf/fpdf"
	"github.com/molecule-dev/molecule/go/utilities/canvasrender"
)

type lottiePoint [2]float64

func (point lottiePoint) minus(other lottiePoint) lottiePoint {
	return lottiePoint{point[0] - other[0], point[1] - other[1]}
}

type lottiePath struct {
	Incoming []lottiePoint `json:"i"`
	Outgoing []lottiePoint `json:"o"`
	Vertices []lottiePoint `json:"v"`
	Closed   bool          `json:"c"`
}

func (path *lottiePath) append(point lottiePoint) {
	path.Incoming = append(path.Incoming, lottiePoint{})
	path.Outgoing = append(path.Outgoing, lottiePoint{})
	path.Vertices = append(path.Vertices, point)
}

var lottiePathToken = regexp.MustCompile(`[MLHVCQZmlhvcqz]|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`)

func lottieSVGPaths(samples []canvasrender.Layer, remaining *int) ([]attributes, error) {
	type frame struct {
		index int
		paths []lottiePath
	}
	var changes []frame
	previous := ""
	for index, sample := range samples {
		if index != 0 && sample.D == previous {
			continue
		}
		paths, err := readLottiePaths(sample.D)
		if err != nil {
			return nil, err
		}
		if len(changes) != 0 && len(paths) != len(changes[0].paths) {
			return nil, ErrDocument
		}
		for _, path := range paths {
			*remaining -= len(path.Vertices)
			if *remaining < 0 {
				return nil, ErrDocument
			}
		}
		changes = append(changes, frame{index, paths})
		previous = sample.D
	}
	result := make([]attributes, 0, len(changes[0].paths))
	for index, path := range changes[0].paths {
		geometry := constant(path)
		if len(changes) > 1 {
			keyframes := make([]attributes, 0, len(changes))
			for _, change := range changes {
				keyframes = append(keyframes, attributes{"t": change.index, "s": []lottiePath{change.paths[index]}, "h": 1})
			}
			geometry = attributes{"a": 1, "k": keyframes}
		}
		result = append(result, attributes{"ty": "sh", "d": 1, "ks": geometry})
	}
	return result, nil
}

func readLottiePaths(input string) ([]lottiePath, error) {
	if len(input) == 0 || len(input) > 32<<10 {
		return nil, ErrDocument
	}
	var svg bytes.Buffer
	svg.WriteString(`<svg width="1" height="1"><path d="`)
	end := 0
	closed := false
	for _, token := range lottiePathToken.FindAllStringIndex(input, -1) {
		if strings.Trim(input[end:token[0]], " \t\r\n,") != "" {
			return nil, ErrDocument
		}
		value := input[token[0]:token[1]]
		if len(value) == 1 && strings.ContainsRune("MLHVCQZmlhvcqz", rune(value[0])) {
			if closed && value != "M" {
				return nil, ErrDocument
			}
			closed = value == "Z" || value == "z"
		} else {
			if closed {
				return nil, ErrDocument
			}
			number, err := strconv.ParseFloat(value, 64)
			if err != nil || math.Abs(number) > 1e6 {
				return nil, ErrDocument
			}
			value = strconv.FormatFloat(number, 'g', -1, 64)
		}
		svg.WriteString(value)
		svg.WriteByte(' ')
		end = token[1]
	}
	if strings.Trim(input[end:], " \t\r\n") != "" {
		return nil, ErrDocument
	}
	svg.WriteString(`"/></svg>`)
	parsed, err := fpdf.SVGBasicParse(svg.Bytes())
	if err != nil || len(parsed.Segments) != 1 || len(parsed.Segments[0]) > 4096 {
		return nil, ErrDocument
	}
	return toLottiePaths(parsed.Segments[0])
}

func toLottiePaths(segments []fpdf.SVGBasicSegmentType) ([]lottiePath, error) {
	var paths []lottiePath
	for _, segment := range segments {
		args := segment.Arg
		if segment.Cmd == 'M' {
			path := lottiePath{}
			path.append(lottiePoint{args[0], args[1]})
			paths = append(paths, path)
			continue
		}
		if len(paths) == 0 || paths[len(paths)-1].Closed {
			return nil, ErrDocument
		}
		path := &paths[len(paths)-1]
		last := len(path.Vertices) - 1
		start := path.Vertices[last]
		switch segment.Cmd {
		case 'Z':
			path.Closed = true
		case 'L':
			path.append(lottiePoint{args[0], args[1]})
		case 'H':
			path.append(lottiePoint{args[0], start[1]})
		case 'V':
			path.append(lottiePoint{start[0], args[0]})
		case 'C':
			end := lottiePoint{args[4], args[5]}
			path.append(end)
			path.Outgoing[last] = lottiePoint{args[0], args[1]}.minus(start)
			path.Incoming[last+1] = lottiePoint{args[2], args[3]}.minus(end)
		case 'Q':
			control, end := lottiePoint{args[0], args[1]}, lottiePoint{args[2], args[3]}
			out, in := control.minus(start), control.minus(end)
			path.append(end)
			path.Outgoing[last] = lottiePoint{out[0] * 2 / 3, out[1] * 2 / 3}
			path.Incoming[last+1] = lottiePoint{in[0] * 2 / 3, in[1] * 2 / 3}
		default:
			return nil, ErrDocument
		}
	}
	if len(paths) == 0 {
		return nil, ErrDocument
	}
	return paths, nil
}
