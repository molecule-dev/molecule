package exportpptx

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"slices"
	"strconv"
	"strings"
)

type HandlerOptions struct {
	// ResolveImage returns approved image bytes or an image data URI as bytes.
	ResolveImage func(context.Context, string, Element) ([]byte, error)
	Validate     func(context.Context, Deck, Options) error
}

// Handler serves the PowerPoint export endpoint. Register it behind the app's
// authentication and quota middleware when accepting requests from clients.
func Handler(settings HandlerOptions) http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost {
			response.Header().Set("Allow", http.MethodPost)
			writeError(response, http.StatusMethodNotAllowed, "Method not allowed")
			return
		}
		deck, options, err := decodeRequest(http.MaxBytesReader(response, request.Body, 12<<20))
		if err != nil {
			writeError(response, http.StatusBadRequest, err.Error())
			return
		}
		if settings.ResolveImage == nil {
			for _, slide := range deck.Slides {
				for _, element := range slide.Elements {
					if element.Kind == "image" && element.Src != "" {
						writeError(response, http.StatusBadRequest, "Image elements must carry their bytes (`data`). This handler does not read a `src` path or URL.")
						return
					}
				}
			}
		}
		if settings.Validate != nil {
			if err := settings.Validate(request.Context(), deck, options.Options); err != nil {
				writeError(response, http.StatusBadRequest, err.Error())
				return
			}
		}
		options.ResolveImage = settings.ResolveImage
		if options.filenameSet && options.Filename == "" {
			options.Filename = SanitizeFilename("")
		}
		result, err := Export(request.Context(), deck, options.Options)
		if err != nil {
			writeError(response, http.StatusBadRequest, err.Error())
			return
		}
		response.Header().Set("Content-Type", result.ContentType)
		disposition := mime.FormatMediaType("attachment", map[string]string{"filename": result.Filename})
		if strings.IndexFunc(result.Filename, func(r rune) bool { return r > 127 }) < 0 {
			disposition = "attachment; filename=" + strconv.Quote(result.Filename)
		}
		response.Header().Set("Content-Disposition", disposition)
		response.Header().Set("Content-Length", strconv.Itoa(len(result.Buffer)))
		_, _ = response.Write(result.Buffer)
	})
}

type requestOptions struct {
	Options
	filenameSet bool
}

func decodeRequest(reader io.Reader) (Deck, requestOptions, error) {
	var top map[string]json.RawMessage
	var options requestOptions
	decoder := json.NewDecoder(reader)
	if decoder.Decode(&top) != nil || top == nil || decoder.Decode(new(json.RawMessage)) != io.EOF {
		return Deck{}, options, errors.New("Request body must be a JSON object")
	}
	var envelope map[string]json.RawMessage
	var optionFields map[string]json.RawMessage
	if json.Unmarshal(top["deck"], &envelope) == nil && envelope != nil {
		_ = json.Unmarshal(top["options"], &optionFields)
		top = envelope
	}
	var slides []json.RawMessage
	if json.Unmarshal(top["slides"], &slides) != nil || slides == nil {
		if envelope != nil {
			return Deck{}, options, errors.New("deck.slides must be an array")
		}
		return Deck{}, options, errors.New("Request body must contain `slides` (or `deck.slides`)")
	}
	deck := Deck{Slides: make([]Slide, len(slides))}
	for index, raw := range slides {
		var fields map[string]json.RawMessage
		if json.Unmarshal(raw, &fields) != nil || fields == nil {
			return Deck{}, options, errors.New("deck.slides contains a malformed slide")
		}
		if !validSlideFields(fields) || json.Unmarshal(raw, &deck.Slides[index]) != nil {
			return Deck{}, options, errors.New("deck.slides contains a malformed slide or element")
		}
	}
	for _, field := range []struct {
		key   string
		value *string
	}{{"title", &deck.Title}, {"author", &deck.Author}, {"subject", &deck.Subject}, {"company", &deck.Company}} {
		if raw, exists := top[field.key]; exists && !readString(raw, field.value) {
			return Deck{}, options, errors.New("deck metadata must be strings")
		}
	}
	if raw, exists := optionFields["filename"]; exists {
		if !readString(raw, &options.Filename) {
			return Deck{}, options, errors.New("options.filename must be a string")
		}
		options.filenameSet = true
	}
	return deck, options, nil
}

func validSlideFields(fields map[string]json.RawMessage) bool {
	for _, key := range []string{"layout", "background", "notes"} {
		if raw, exists := fields[key]; exists && !readString(raw, new(string)) {
			return false
		}
	}
	if raw := fields["layout"]; raw != nil {
		var layout string
		if !readString(raw, &layout) || (layout != "standard" && layout != "widescreen") {
			return false
		}
	}
	if raw, exists := fields["elements"]; exists {
		var elements []map[string]json.RawMessage
		if json.Unmarshal(raw, &elements) != nil || elements == nil {
			return false
		}
		for _, element := range elements {
			if !validElementFields(element) {
				return false
			}
		}
	}
	return true
}

func validElementFields(fields map[string]json.RawMessage) bool {
	for _, key := range []string{"x", "y", "w", "h"} {
		if raw := fields[key]; len(raw) == 0 || string(raw) == "null" {
			return false
		}
	}
	var kind string
	if !readString(fields["kind"], &kind) {
		return false
	}
	switch kind {
	case "text":
		return readString(fields["body"], new(string)) && nonNullFields(fields, "fontFace", "fontSize", "color", "bold", "italic", "underline") &&
			(fields["align"] == nil || enumField(fields["align"], "left", "center", "right", "justify")) &&
			(fields["valign"] == nil || enumField(fields["valign"], "top", "middle", "bottom"))
	case "image":
		return fields["buffer"] == nil && nonNullFields(fields, "src", "data", "mimeType", "altText")
	case "shape":
		return enumField(fields["shape"], "rect", "roundedRect", "ellipse", "line") &&
			nonNullFields(fields, "fill", "line", "lineWidth", "rectRadius")
	case "chart":
		var series []map[string]json.RawMessage
		if !enumField(fields["chart"], "bar", "line", "pie") || !nonNullFields(fields, "title", "showLegend") ||
			json.Unmarshal(fields["series"], &series) != nil || series == nil {
			return false
		}
		for _, entry := range series {
			var points []map[string]json.RawMessage
			if !readString(entry["name"], new(string)) || json.Unmarshal(entry["data"], &points) != nil || points == nil {
				return false
			}
			for _, point := range points {
				if !readString(point["label"], new(string)) || len(point["value"]) == 0 || string(point["value"]) == "null" {
					return false
				}
			}
		}
		return true
	default:
		return false
	}
}

func nonNullFields(fields map[string]json.RawMessage, names ...string) bool {
	for _, name := range names {
		if string(fields[name]) == "null" {
			return false
		}
	}
	return true
}

func enumField(raw json.RawMessage, choices ...string) bool {
	var option string
	return readString(raw, &option) && slices.Contains(choices, option)
}

func readString(raw json.RawMessage, value *string) bool {
	return len(raw) != 0 && raw[0] == '"' && json.Unmarshal(raw, value) == nil
}

func writeError(response http.ResponseWriter, status int, message string) {
	response.Header().Set("Content-Type", "application/json")
	response.WriteHeader(status)
	_ = json.NewEncoder(response).Encode(map[string]string{"error": message})
}
