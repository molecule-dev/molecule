package exportpptx

import (
	"bytes"
	"encoding/xml"
	"io"
	"regexp"
	"strconv"
	"strings"
)

const svgNamespace = "http://www.w3.org/2000/svg"

var svgElements = strings.Fields(`svg g defs title desc path rect circle ellipse line polyline polygon
	text tspan linearGradient radialGradient stop`)
var svgGeometry = strings.Fields(`id version viewBox preserveAspectRatio x y x1 y1 x2 y2 cx cy r rx ry
	fx fy fr dx dy width height d points transform gradientTransform gradientUnits spreadMethod offset
	textLength lengthAdjust`)
var svgPresentation = strings.Fields(`color fill fill-opacity fill-rule opacity stroke stroke-opacity stroke-width
	stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset vector-effect
	font-family font-size font-style font-weight text-anchor dominant-baseline alignment-baseline
	letter-spacing word-spacing stop-color stop-opacity display visibility`)

var svgPaintReference = regexp.MustCompile(`^url\(#[A-Za-z_][A-Za-z0-9_.:-]*\)$`)
var svgLength = regexp.MustCompile(`^([+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))(px|pt|pc|cm|mm|in|%)?$`)

// staticSVG permits passive vector media without external references or scripts.
// The original SVG is kept so office apps can scale the image as vector artwork.
func staticSVG(data []byte) bool {
	if len(data) > 1<<20 {
		return false
	}
	decoder := xml.NewDecoder(bytes.NewReader(data))
	depth, count := 0, 0
	for {
		token, err := decoder.Token()
		if err != nil {
			return err == io.EOF && count > 0 && depth == 0
		}
		switch token := token.(type) {
		case xml.StartElement:
			root := depth == 0
			if token.Name.Space != svgNamespace || !svgName(token.Name.Local, svgElements) ||
				root != (token.Name.Local == "svg") || (root && count != 0) || !svgAttributes(token, root) {
				return false
			}
			depth++
			count++
			if depth > 32 || count > 4096 {
				return false
			}
		case xml.EndElement:
			depth--
		case xml.CharData:
			if depth == 0 && len(bytes.TrimSpace(token)) != 0 {
				return false
			}
		case xml.Comment:
			// Comments do not affect vector drawing.
		case xml.ProcInst:
			if count != 0 || token.Target != "xml" || !bytes.HasPrefix(data, []byte("<?xml ")) {
				return false
			}
		default:
			return false
		}
	}
}

func svgAttributes(node xml.StartElement, root bool) bool {
	if len(node.Attr) > 80 {
		return false
	}
	var width, height float64
	seen := make(map[xml.Name]bool, len(node.Attr))
	for _, attr := range node.Attr {
		if seen[attr.Name] || len(attr.Value) > 32<<10 {
			return false
		}
		seen[attr.Name] = true
		name := attr.Name.Local
		switch {
		case attr.Name.Space == "xmlns" || attr.Name == (xml.Name{Local: "xmlns"}):
			// Namespace declarations may identify this SVG, with or without a prefix.
			if attr.Value != svgNamespace || (attr.Name.Space == "xmlns" && (name == "xml" || name == "xmlns")) {
				return false
			}
		case attr.Name.Space != "":
			return false
		case root && (name == "width" || name == "height"):
			length, valid := svgPixelLength(attr.Value)
			if !valid {
				return false
			}
			if name == "width" {
				width = length
			} else {
				height = length
			}
		case name == "style":
			for _, declaration := range strings.Split(attr.Value, ";") {
				if strings.TrimSpace(declaration) == "" {
					continue
				}
				key, value, found := strings.Cut(declaration, ":")
				key = strings.TrimSpace(key)
				if !found || !svgName(key, svgPresentation) || !svgValue(key, value) {
					return false
				}
			}
		case svgName(name, svgGeometry) || svgName(name, svgPresentation):
			if !svgValue(name, attr.Value) {
				return false
			}
		default:
			return false
		}
	}
	return width*height <= 16<<20
}

func svgName(name string, allowed []string) bool {
	for _, value := range allowed {
		if value == name {
			return true
		}
	}
	return false
}

func svgValue(name, raw string) bool {
	value := strings.ToLower(strings.TrimSpace(raw))
	if (name == "fill" || name == "stroke") && svgPaintReference.MatchString(strings.TrimSpace(raw)) {
		return true
	}
	return !strings.ContainsAny(value, "\\@<>;") && !strings.Contains(value, "/*") &&
		!strings.Contains(value, "url") && !strings.Contains(value, "expression(")
}

func svgPixelLength(raw string) (float64, bool) {
	match := svgLength.FindStringSubmatch(strings.TrimSpace(raw))
	if match == nil {
		return 0, false
	}
	value, err := strconv.ParseFloat(match[1], 64)
	if err != nil || value <= 0 {
		return 0, false
	}
	switch match[2] {
	case "%":
		return 0, value <= 100
	case "pt":
		value *= 96.0 / 72
	case "pc":
		value *= 16
	case "cm":
		value *= 96.0 / 2.54
	case "mm":
		value *= 96.0 / 25.4
	case "in":
		value *= 96
	}
	return value, value <= 8192
}
