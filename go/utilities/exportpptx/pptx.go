// Package exportpptx writes an editable Open XML presentation.
package exportpptx

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"maps"
	"math"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	_ "golang.org/x/image/bmp"
	_ "golang.org/x/image/webp"
)

const ContentType = "application/vnd.openxmlformats-officedocument.presentationml.presentation"

var (
	ErrDeck  = errors.New("PowerPoint export: invalid deck")
	ErrImage = errors.New("PowerPoint export: invalid or unapproved image")
)

type Box struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
	W float64 `json:"w"`
	H float64 `json:"h"`
}

type Element struct {
	Box
	Kind       string   `json:"kind"`
	Body       string   `json:"body,omitempty"`
	FontFace   string   `json:"fontFace,omitempty"`
	FontSize   float64  `json:"fontSize,omitempty"`
	Color      string   `json:"color,omitempty"`
	Bold       bool     `json:"bold,omitempty"`
	Italic     bool     `json:"italic,omitempty"`
	Underline  bool     `json:"underline,omitempty"`
	Align      string   `json:"align,omitempty"`
	VAlign     string   `json:"valign,omitempty"`
	Shape      string   `json:"shape,omitempty"`
	Fill       string   `json:"fill,omitempty"`
	Line       string   `json:"line,omitempty"`
	LineWidth  float64  `json:"lineWidth,omitempty"`
	RectRadius *float64 `json:"rectRadius,omitempty"`
	Src        string   `json:"src,omitempty"`
	Data       string   `json:"data,omitempty"`
	Buffer     []byte   `json:"buffer,omitempty"`
	MIMEType   string   `json:"mimeType,omitempty"`
	AltText    string   `json:"altText,omitempty"`
	Chart      string   `json:"chart,omitempty"`
	Series     []Series `json:"series,omitempty"`
	Title      string   `json:"title,omitempty"`
	ShowLegend *bool    `json:"showLegend,omitempty"`
}

func (e *Element) UnmarshalJSON(raw []byte) error {
	type element Element
	input := struct {
		*element
		LineWidth *float64 `json:"lineWidth"`
	}{element: (*element)(e)}
	if err := json.Unmarshal(raw, &input); err != nil {
		return err
	}
	if input.LineWidth != nil {
		e.LineWidth = *input.LineWidth
		if e.Kind == "shape" && e.Line == "" {
			e.Line = "000000"
		}
	}
	return nil
}

type Point struct {
	Label string  `json:"label"`
	Value float64 `json:"value"`
}

type Series struct {
	Name string  `json:"name"`
	Data []Point `json:"data"`
}

type Slide struct {
	Layout     string    `json:"layout,omitempty"`
	Background string    `json:"background,omitempty"`
	Elements   []Element `json:"elements"`
	Notes      string    `json:"notes,omitempty"`
}

type Deck struct {
	Title   string  `json:"title,omitempty"`
	Author  string  `json:"author,omitempty"`
	Subject string  `json:"subject,omitempty"`
	Company string  `json:"company,omitempty"`
	Slides  []Slide `json:"slides"`
}

type Options struct {
	Filename string
	// ResolveImage returns approved image bytes or an image data URI as bytes.
	ResolveImage func(context.Context, string, Element) ([]byte, error)
}

type Result struct {
	Buffer      []byte
	Filename    string
	ContentType string
}

type presentation struct {
	files      map[string][]byte
	overrides  map[string]string
	mediaCount int
	chartCount int
	bytes      int
	withNotes  bool
}

const maxContainer = 64 << 20

func (deck *presentation) add(location, mime string, data []byte) error {
	if len(data) > maxContainer-deck.bytes || len(deck.files) > 4000 {
		return ErrDeck
	}
	deck.bytes += len(data)
	deck.files[location] = data
	if mime != "" {
		deck.overrides["/"+location] = mime
	}
	return nil
}

func (deck *presentation) addXML(location, mime, xml string) error {
	return deck.add(location, mime, []byte(xmlHeader+xml))
}

// Export builds the complete ZIP container before returning any bytes.
func Export(ctx context.Context, deck Deck, options Options) (Result, error) {
	if deck.Slides == nil || len(deck.Slides) > 250 || len(deck.Title)+len(deck.Author)+len(deck.Subject)+len(deck.Company) > 16<<10 {
		return Result{}, ErrDeck
	}
	for _, value := range []string{deck.Title, deck.Author, deck.Subject, deck.Company} {
		if !validText(value) {
			return Result{}, ErrDeck
		}
	}
	out := &presentation{files: make(map[string][]byte), overrides: make(map[string]string)}
	var format string
	for index, slide := range deck.Slides {
		if ctx.Err() != nil {
			return Result{}, ctx.Err()
		}
		if format == "" && slide.Layout != "" {
			format = slide.Layout
		}
		if slide.Layout != "" && slide.Layout != "widescreen" && slide.Layout != "standard" {
			return Result{}, ErrDeck
		}
		if err := out.slide(ctx, index+1, slide, options); err != nil {
			return Result{}, err
		}
	}
	if err := out.finish(deck, format); err != nil {
		return Result{}, err
	}
	var buffer bytes.Buffer
	archive := zip.NewWriter(&buffer)
	for _, location := range slices.Sorted(maps.Keys(out.files)) {
		if ctx.Err() != nil {
			archive.Close()
			return Result{}, ctx.Err()
		}
		file, err := archive.Create(location)
		if err != nil {
			return Result{}, ErrDeck
		}
		if _, err := file.Write(out.files[location]); err != nil {
			return Result{}, ErrDeck
		}
	}
	if err := archive.Close(); err != nil {
		return Result{}, ErrDeck
	}
	name := options.Filename
	if name == "" {
		name = deck.Title
	}
	return Result{Buffer: buffer.Bytes(), Filename: SanitizeFilename(name), ContentType: ContentType}, nil
}

var filenameChars = regexp.MustCompile(`[\x00-\x1f\x7f<>:"/\\|?*]+`)
var rgb = regexp.MustCompile(`^[0-9a-fA-F]{6}$`)

// SanitizeFilename produces a bounded presentation filename without path separators.
func SanitizeFilename(raw string) string {
	name := strings.Join(strings.Fields(filenameChars.ReplaceAllString(raw, " ")), " ")
	if len(name) > 245 {
		end := 245
		for !utf8.RuneStart(name[end]) {
			end--
		}
		name = strings.TrimSpace(name[:end])
	}
	if name == "" {
		name = "deck"
	}
	if !strings.HasSuffix(strings.ToLower(name), ".pptx") {
		name += ".pptx"
	}
	return name
}

func validText(text string) bool {
	return utf8.ValidString(text) && !strings.ContainsFunc(text, func(char rune) bool {
		return (char < 32 && char != '\t' && char != '\n' && char != '\r') || char == '\ufffe' || char == '\uffff'
	})
}

func escape(raw string) string {
	var text strings.Builder
	_ = xml.EscapeText(&text, []byte(raw))
	return text.String()
}

func fill(raw string) (string, error) {
	if raw == "" {
		return `<a:noFill/>`, nil
	}
	color := strings.TrimPrefix(raw, "#")
	if !rgb.MatchString(color) {
		return "", ErrDeck
	}
	return `<a:solidFill><a:srgbClr val="` + strings.ToUpper(color) + `"/></a:solidFill>`, nil
}

func geometry(box Box, line bool) (string, error) {
	if !(box.X >= -120 && box.X <= 120 && box.Y >= -120 && box.Y <= 120 && box.W >= 0 && box.W <= 120 && box.H >= 0 && box.H <= 120) ||
		(!line && (box.W == 0 || box.H == 0)) || (box.W == 0 && box.H == 0) {
		return "", ErrDeck
	}
	return fmt.Sprintf(`<a:off x="%d" y="%d"/><a:ext cx="%d" cy="%d"/>`, emu(box.X), emu(box.Y), emu(box.W), emu(box.H)), nil
}

func emu(inches float64) int64 { return int64(math.Round(inches * 914400)) }

var rasterFormats = map[string]string{"bmp": "image/bmp", "gif": "image/gif", "jpeg": "image/jpeg", "png": "image/png", "webp": "image/webp"}

const svgMIME = "image/svg+xml"

func imageData(ctx context.Context, element Element, options Options) ([]byte, string, error) {
	count := 0
	var data []byte
	declared := element.MIMEType
	if element.Buffer != nil {
		data = element.Buffer
		count++
	}
	if element.Data != "" {
		count++
		var err error
		data, declared, err = decodeImageData(element.Data, declared)
		if err != nil {
			return nil, "", err
		}
	}
	if element.Src != "" {
		count++
		if options.ResolveImage == nil || len(element.Src) > 4096 || count > 1 {
			return nil, "", ErrImage
		}
		var err error
		data, err = options.ResolveImage(ctx, element.Src, element)
		if err != nil {
			if ctx.Err() != nil {
				return nil, "", ctx.Err()
			}
			return nil, "", ErrImage
		}
		if bytes.HasPrefix(data, []byte("data:")) || bytes.HasPrefix(data, []byte("image/")) {
			if len(data) > (11<<20)+128 {
				return nil, "", ErrImage
			}
			data, declared, err = decodeImageData(string(data), declared)
			if err != nil {
				return nil, "", err
			}
		}
	}
	if len(data) == 0 || len(data) > 8<<20 || count != 1 {
		return nil, "", ErrImage
	}
	if err := CheckImageFormat(data, declared, ""); err != nil {
		return nil, "", err
	}
	if head := bytes.TrimSpace(bytes.TrimPrefix(data, []byte("\xef\xbb\xbf"))); len(head) != 0 && head[0] == '<' {
		if (declared != "" && declared != svgMIME) || !staticSVG(head) {
			return nil, "", ErrImage
		}
		return head, "svg", nil
	}
	size, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || size.Width < 1 || size.Height < 1 || size.Width > 8192 || size.Height > 8192 || size.Width*size.Height > 16<<20 ||
		rasterFormats[format] == "" || (declared != "" && declared != rasterFormats[format]) {
		return nil, "", ErrImage
	}
	return data, format, nil
}

func decodeImageData(input, declared string) ([]byte, string, error) {
	header, encoded, hasPayload := strings.Cut(strings.TrimPrefix(input, "data:"), ",")
	mime, hasBase64 := strings.CutSuffix(header, ";base64")
	format, isImage := strings.CutPrefix(mime, "image/")
	if !hasPayload || !hasBase64 || !isImage || (rasterFormats[format] != mime && mime != svgMIME) || (declared != "" && declared != mime) || len(encoded) > 11<<20 {
		return nil, "", ErrImage
	}
	data, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil {
		return nil, "", ErrImage
	}
	return data, mime, nil
}
