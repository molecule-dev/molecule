package imagecompositor

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"mime"
	"net/http"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type HandlerOptions struct {
	Registry *bond.Registry
	Raster   RasterCodec
	Filename string
	Validate func(context.Context, Document, Options) error
}

func ContentTypeForFormat(format Format) string {
	switch format {
	case PNG, JPEG, WebP:
		return "image/" + string(format)
	default:
		return ""
	}
}

func ExtensionForFormat(format Format) string {
	switch format {
	case JPEG:
		return "jpg"
	case PNG, WebP:
		return string(format)
	default:
		return ""
	}
}

func CreateImageCompositeHandler(config HandlerOptions) http.Handler {
	filename := config.Filename
	if filename == "" {
		filename = "composite"
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
			return
		}
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<20))
		var body json.RawMessage
		if err := decoder.Decode(&body); err != nil {
			writeRequestError(w, err)
			return
		}
		var surplus json.RawMessage
		if err := decoder.Decode(&surplus); err != io.EOF {
			writeRequestError(w, err)
			return
		}
		document, options, problem := parseRequest(body)
		if problem != "" {
			writeError(w, http.StatusBadRequest, problem)
			return
		}
		if config.Validate != nil {
			if err := config.Validate(r.Context(), document, options); err != nil {
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
		}
		output, err := CompositeImage(r.Context(), document, options, config.Registry, config.Raster)
		if errors.Is(err, ErrInvalid) {
			writeError(w, http.StatusBadRequest, ErrInvalid.Error())
			return
		}
		if err != nil {
			writeError(w, http.StatusInternalServerError, "Image composition failed")
			return
		}
		format := options.Format
		if format == "" {
			format = PNG
		}
		header := w.Header()
		header.Set("Content-Type", ContentTypeForFormat(format))
		header.Set("Content-Disposition", attachment(filename+"."+ExtensionForFormat(format)))
		header.Set("Content-Length", strconv.Itoa(len(output)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(output)
	})
}

func attachment(filename string) string {
	if strings.ContainsAny(filename, "\r\n\x00") {
		return "attachment"
	}
	if strings.IndexFunc(filename, func(ch rune) bool { return ch < 32 || ch >= 127 }) < 0 {
		return "attachment; filename=" + strconv.Quote(filename)
	}
	return mime.FormatMediaType("attachment", map[string]string{"filename": filename})
}

func writeRequestError(w http.ResponseWriter, err error) {
	var limit *http.MaxBytesError
	if errors.As(err, &limit) {
		writeError(w, http.StatusRequestEntityTooLarge, "Request body is too large")
		return
	}
	writeError(w, http.StatusBadRequest, "Request body must be a JSON object")
}

func writeError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": message})
}

type jsonObject map[string]json.RawMessage

func object(data json.RawMessage) jsonObject {
	var fields jsonObject
	if json.Unmarshal(data, &fields) != nil {
		return nil
	}
	return fields
}

func parseRequest(data json.RawMessage) (Document, Options, string) {
	var document Document
	var options Options
	fields := object(data)
	if fields == nil {
		return document, options, "Request body must be a JSON object"
	}
	docValue := fields["doc"]
	if absent(docValue) {
		docValue = fields["document"]
	}
	doc := object(docValue)
	if doc == nil {
		return document, options, "Request body must contain `doc` (the layered-image document)"
	}
	var layers []json.RawMessage
	if !required(doc, "layers", &layers) || layers == nil {
		return document, options, "doc.layers must be an array"
	}
	var width, height float64
	if !required(doc, "width", &width) || !required(doc, "height", &height) {
		return document, options, "doc.width and doc.height must be numbers"
	}
	opt := object(fields["options"])
	if format := opt["format"]; format != nil && (!required(opt, "format", &options.Format) || ContentTypeForFormat(options.Format) == "") {
		return document, options, "options.format must be one of: png, jpeg, webp"
	}
	if !integer(width) || !integer(height) || !optional(doc, "background", &document.Background) {
		return document, options, "doc has invalid dimensions or background"
	}
	document.Width, document.Height = int(width), int(height)
	if len(layers) > maxLayers {
		return document, options, "doc.layers contains too many layers"
	}
	document.Layers = make([]Layer, len(layers))
	for index, value := range layers {
		layer, ok := readLayer(object(value))
		if !ok {
			return document, options, "doc.layers contains a malformed layer"
		}
		document.Layers[index] = layer
	}
	if !optional(opt, "quality", &options.Quality) {
		return document, options, "options has an invalid quality or resize"
	}
	if value := opt["resize"]; value != nil {
		resize := object(value)
		options.Resize = new(Resize)
		if resize == nil || !optional(resize, "width", &options.Resize.Width) || !optional(resize, "height", &options.Resize.Height) {
			return document, options, "options has an invalid quality or resize"
		}
	}
	return document, options, ""
}

func readLayer(fields jsonObject) (Layer, bool) {
	var layer Layer
	position := object(fields["position"])
	if !required(fields, "kind", &layer.Kind) || !required(position, "x", &layer.Position.X) || !required(position, "y", &layer.Position.Y) ||
		!optional(position, "width", &layer.Position.Width) || !optional(position, "height", &layer.Position.Height) ||
		!optional(fields, "opacity", &layer.Opacity) || !optional(fields, "blendMode", &layer.BlendMode) {
		return layer, false
	}
	if fields["blendMode"] != nil && layer.BlendMode != Normal && layer.BlendMode != Multiply && layer.BlendMode != Screen && layer.BlendMode != Overlay {
		return layer, false
	}
	if value := fields["mask"]; value != nil {
		mask := object(value)
		layer.Mask = new(Mask)
		var ok bool
		layer.Mask.Data, ok = readBuffer(mask["data"])
		if !ok || !required(mask, "width", &layer.Mask.Width) || !required(mask, "height", &layer.Mask.Height) {
			return layer, false
		}
	}
	switch layer.Kind {
	case "fill":
		ok := required(fields, "color", &layer.Color)
		return layer, ok
	case "image":
		var ok bool
		layer.Source, ok = readBuffer(fields["src"])
		return layer, ok
	case "gradient":
		var ok bool
		layer.Gradient, ok = readGradient(object(fields["gradient"]))
		return layer, ok
	default:
		return layer, false
	}
}

func readGradient(fields jsonObject) (*Gradient, bool) {
	gradient := new(Gradient)
	var stops []json.RawMessage
	if !required(fields, "type", &gradient.Type) || !required(fields, "stops", &stops) || stops == nil || len(stops) > 256 {
		return nil, false
	}
	gradient.Stops = make([]GradientStop, len(stops))
	for index, value := range stops {
		stop, source := &gradient.Stops[index], object(value)
		if !required(source, "offset", &stop.Offset) || !required(source, "color", &stop.Color) {
			return nil, false
		}
	}
	switch gradient.Type {
	case "linear":
		return gradient, required(fields, "x0", &gradient.X0) && required(fields, "y0", &gradient.Y0) &&
			required(fields, "x1", &gradient.X1) && required(fields, "y1", &gradient.Y1)
	case "radial":
		return gradient, required(fields, "cx", &gradient.CX) && required(fields, "cy", &gradient.CY) && required(fields, "r", &gradient.R)
	default:
		return nil, false
	}
}

func readBuffer(encoded json.RawMessage) ([]byte, bool) {
	fields := object(encoded)
	var kind string
	// encoding/json accepts base64 strings for []byte, while Node's Buffer shape is an array.
	data := bytes.TrimSpace(fields["data"])
	if !required(fields, "type", &kind) || kind != "Buffer" || len(data) == 0 || data[0] != '[' || bytes.Contains(data, []byte("null")) {
		return nil, false
	}
	var result []byte
	err := json.Unmarshal(data, &result)
	return result, err == nil
}

func required(fields jsonObject, name string, value any) bool {
	return !absent(fields[name]) && json.Unmarshal(fields[name], value) == nil
}

func optional(fields jsonObject, name string, value any) bool {
	return fields[name] == nil || required(fields, name, value)
}

func absent(value json.RawMessage) bool {
	return len(value) == 0 || bytes.Equal(bytes.TrimSpace(value), []byte("null"))
}

func integer(value float64) bool { return value == math.Trunc(value) && math.Abs(value) <= 1<<30 }
