package canvasrender

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strconv"
)

type HandlerOptions struct {
	Filename string
	Validate func(context.Context, Document, Options) error
}

var responseFilename = regexp.MustCompile(`^[a-zA-Z0-9_.-]+$`)

// Handler creates the POST /canvas/render handler. Mount it with the route's
// authentication and quota middleware when hosting user-supplied documents.
func (r *Renderer) Handler(settings HandlerOptions) (http.Handler, error) {
	if settings.Filename == "" {
		settings.Filename = "canvas"
	}
	if !responseFilename.MatchString(settings.Filename) {
		return nil, errors.New("The canvas response filename contains invalid characters")
	}
	return http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			canvasError(w, http.StatusMethodNotAllowed, "Method not allowed")
			return
		}
		doc, options, err := decodeCanvasRequest(http.MaxBytesReader(w, request.Body, 8<<20))
		if err != nil {
			canvasError(w, http.StatusBadRequest, err.Error())
			return
		}
		ctx := request.Context()
		if settings.Validate != nil {
			if err := settings.Validate(ctx, doc, options); err != nil {
				canvasError(w, http.StatusBadRequest, err.Error())
				return
			}
		}
		result, err := r.Render(ctx, doc, options)
		if err != nil {
			if errors.Is(err, ErrDocument) || errors.Is(err, ErrImage) {
				canvasError(w, http.StatusBadRequest, err.Error())
			} else {
				canvasError(w, http.StatusInternalServerError, ErrRender.Error())
			}
			return
		}
		w.Header().Set("Content-Type", result.ContentType)
		w.Header().Set("Content-Disposition", "attachment; filename="+strconv.Quote(settings.Filename+"."+result.Extension))
		w.Header().Set("Content-Length", strconv.Itoa(len(result.Buffer)))
		_, _ = w.Write(result.Buffer)
	}), nil
}

func canvasError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": message})
}

func decodeCanvasRequest(body io.Reader) (Document, Options, error) {
	var envelope map[string]json.RawMessage
	decoder := json.NewDecoder(body)
	if decoder.Decode(&envelope) != nil || envelope == nil || decoder.Decode(new(json.RawMessage)) != io.EOF {
		return Document{}, Options{}, errors.New("Request body must be a JSON object")
	}
	raw := envelope["doc"]
	if len(raw) == 0 || string(raw) == "null" {
		raw = envelope["document"]
	}
	var document map[string]any
	if json.Unmarshal(raw, &document) != nil || document == nil {
		return Document{}, Options{}, errors.New("Request body must contain `doc` (the canvas document)")
	}
	layers, ok := document["layers"].([]any)
	if !ok {
		return Document{}, Options{}, errors.New("doc.layers must be an array")
	}
	if !canvasNumbers(document, true, "width", "height") {
		return Document{}, Options{}, errors.New("doc.width and doc.height must be numbers")
	}
	var fields map[string]any
	_ = json.Unmarshal(envelope["options"], &fields)
	format, _ := fields["format"].(string)
	if format != "png" && format != "svg" && format != "pdf" {
		return Document{}, Options{}, errors.New("options.format must be one of: png, svg, pdf")
	}
	if !canvasStrings(document, "background") {
		return Document{}, Options{}, errors.New("doc dimensions and background must be valid")
	}
	for _, layer := range layers {
		if !canvasLayer(layer, 0) {
			return Document{}, Options{}, errors.New("doc.layers contains a malformed layer")
		}
	}
	if !canvasNumbers(fields, false, "width", "height", "dpi") {
		return Document{}, Options{}, errors.New("options.width, options.height and options.dpi must be numbers")
	}
	var doc Document
	var options Options
	if json.Unmarshal(raw, &doc) != nil || json.Unmarshal(envelope["options"], &options) != nil {
		return Document{}, Options{}, ErrDocument
	}
	return doc, options, nil
}

func canvasLayer(value any, depth int) bool {
	layer, ok := value.(map[string]any)
	if !ok || depth >= 32 || !canvasNumbers(layer, false, "x", "y", "rotation", "scaleX", "scaleY", "opacity") {
		return false
	}
	kind, _ := layer["kind"].(string)
	if kind == "group" {
		children, ok := layer["children"].([]any)
		if !ok {
			return false
		}
		for _, child := range children {
			if !canvasLayer(child, depth+1) {
				return false
			}
		}
		return true
	}
	if kind == "image" {
		_, source := layer["src"]
		_, data := layer["data"]
		_, buffer := layer["buffer"]
		return source != data && !buffer && canvasStrings(layer, "src", "data", "mimeType") &&
			canvasNumbers(layer, true, "x", "y", "width", "height")
	}
	if !canvasStrings(layer, "fill", "stroke") || !canvasNumbers(layer, false, "strokeWidth") {
		return false
	}
	switch kind {
	case "rect", "ellipse":
		return canvasNumbers(layer, true, "x", "y", "width", "height") && (kind == "ellipse" || canvasNumbers(layer, false, "radius"))
	case "line":
		return canvasNumbers(layer, true, "x1", "y1", "x2", "y2")
	case "path":
		_, ok := layer["d"].(string)
		return ok
	case "text":
		if _, ok := layer["text"].(string); !ok || !canvasNumbers(layer, true, "x", "y") ||
			!canvasStrings(layer, "fontFamily") || !canvasNumbers(layer, false, "fontSize") {
			return false
		}
		if weight, exists := layer["fontWeight"]; exists {
			switch weight.(type) {
			case string, float64:
			default:
				return false
			}
		}
		if italic, exists := layer["italic"]; exists {
			if _, ok := italic.(bool); !ok {
				return false
			}
		}
		return optionalCanvasEnum(layer, "align", "left", "center", "right") &&
			optionalCanvasEnum(layer, "baseline", "top", "middle", "alphabetic", "bottom")
	default:
		return false
	}
}

func canvasNumbers(fields map[string]any, required bool, names ...string) bool {
	for _, name := range names {
		value, exists := fields[name]
		if _, ok := value.(float64); (exists || required) && !ok {
			return false
		}
	}
	return true
}

func canvasStrings(fields map[string]any, names ...string) bool {
	for _, name := range names {
		if value, exists := fields[name]; exists {
			if _, ok := value.(string); !ok {
				return false
			}
		}
	}
	return true
}

func optionalCanvasEnum(fields map[string]any, field string, values ...string) bool {
	value, exists := fields[field]
	text, ok := value.(string)
	return !exists || ok && slices.Contains(values, text)
}
