package minimax

import (
	"encoding/base64"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/aivideo"
	"github.com/molecule-dev/molecule/go/internal/publicnet"
)

var dimensionsPattern = regexp.MustCompile(`^[0-9]+x[0-9]+$`)

type imageSource struct {
	URL string `json:"url"`
}

type contentItem struct {
	Type  string       `json:"type"`
	Text  string       `json:"text,omitempty"`
	Image *imageSource `json:"image_url,omitempty"`
	Role  string       `json:"role,omitempty"`
}

type extra struct {
	PromptExpansionMode PromptExpansionMode `json:"prompt_expansion_mode"`
}

type request struct {
	Model      string        `json:"model"`
	Content    []contentItem `json:"content"`
	Duration   int           `json:"duration"`
	Resolution string        `json:"resolution"`
	Ratio      string        `json:"ratio"`
	Extra      *extra        `json:"extra,omitempty"`
}

func generationRequest(params aivideo.GenerateParams, config Config) (request, error) {
	model := params.Model
	if model == "" {
		model = config.DefaultModel
	}
	switch model {
	case DefaultModel, HighspeedModel, LiteModel, MaxModel:
	default:
		return request{}, aivideo.ErrInput
	}
	if len(params.Prompt) > maxRequestBytes || strings.TrimSpace(params.Prompt) == "" {
		return request{}, aivideo.ErrInput
	}
	minimum := 4
	if model == MaxModel {
		minimum = 5
	}
	duration := DefaultDurationSeconds
	if params.DurationSeconds != nil {
		rounded := math.Round(*params.DurationSeconds)
		if math.IsNaN(rounded) || rounded < float64(minimum) || rounded > 15 {
			return request{}, aivideo.ErrInput
		}
		duration = int(rounded)
	}
	width, height := params.Width, params.Height
	if params.Resolution != "" {
		input := strings.TrimSpace(params.Resolution)
		if !dimensionsPattern.MatchString(input) {
			return request{}, aivideo.ErrInput
		}
		x, y, _ := strings.Cut(input, "x")
		width, _ = strconv.Atoi(x)
		height, _ = strconv.Atoi(y)
		if width <= 0 || height <= 0 {
			return request{}, aivideo.ErrInput
		}
	}
	if width < 0 || height < 0 {
		return request{}, aivideo.ErrInput
	}
	result := request{Model: model, Duration: duration, Resolution: DefaultResolution, Ratio: DefaultRatio,
		Content: []contentItem{{Type: "text", Text: params.Prompt}}}
	if width > 0 && height > 0 {
		switch edge := min(width, height); {
		case edge <= 624:
			result.Resolution = "480P"
		case edge > 1104:
			result.Resolution = "2K"
		}
		result.Ratio = nearestRatio(width, height)
	}
	if result.Resolution == "2K" && model != DefaultModel || result.Resolution == "480P" && model == DefaultModel {
		return request{}, aivideo.ErrInput
	}
	if config.PromptExpansionMode != "" {
		if model != MaxModel {
			return request{}, aivideo.ErrInput
		}
		switch config.PromptExpansionMode {
		case Disabled, Balanced, Quality:
			result.Extra = &extra{PromptExpansionMode: config.PromptExpansionMode}
		default:
			return request{}, aivideo.ErrInput
		}
	}
	if params.Image != nil {
		value, ok := firstFrame(*params.Image)
		if !ok || model == LiteModel {
			return request{}, aivideo.ErrInput
		}
		result.Ratio = "adaptive"
		result.Content = append(result.Content, contentItem{Type: "image_url", Role: "first_frame", Image: &imageSource{URL: value}})
	}
	return result, nil
}

func nearestRatio(width, height int) string {
	options := []struct {
		name  string
		ratio float64
	}{{"21:9", 21.0 / 9}, {"16:9", 16.0 / 9}, {"4:3", 4.0 / 3}, {"1:1", 1}, {"3:4", 3.0 / 4}, {"9:16", 9.0 / 16}}
	target := math.Log(float64(width) / float64(height))
	name, least := DefaultRatio, math.Inf(1)
	for _, option := range options {
		if distance := math.Abs(math.Log(option.ratio) - target); distance < least {
			name, least = option.name, distance
		}
	}
	return name
}

func mediaURL(value string) bool {
	address, err := url.Parse(value)
	return err == nil && (address.Scheme == "https" || address.Scheme == "http") && address.User == nil &&
		address.Fragment == "" && publicnet.AcceptableHost(address.Hostname())
}

func firstFrame(frame aivideo.Media) (string, bool) {
	if frame.URL != "" {
		if len(frame.Data) != 0 || frame.Base64 != "" || len(frame.URL) > maxRequestBytes {
			return "", false
		}
		value := strings.TrimSpace(frame.URL)
		if mediaURL(value) || strings.HasPrefix(strings.ToLower(value), "mm_file://") && len(value) > len("mm_file://") {
			return value, true
		}
		metadata, data, ok := strings.Cut(value, ",")
		if ok && strings.HasPrefix(strings.ToLower(metadata), "data:image/") && strings.HasSuffix(strings.ToLower(metadata), ";base64") {
			encoded, valid := firstFrame(aivideo.Media{Base64: data})
			return encoded, valid
		}
		return "", false
	}
	data := frame.Data
	if frame.Base64 != "" {
		if len(frame.Data) != 0 || len(frame.Base64) > maxRequestBytes {
			return "", false
		}
		var err error
		data, err = base64.StdEncoding.DecodeString(strings.TrimSpace(frame.Base64))
		if err != nil {
			return "", false
		}
	}
	if len(data) == 0 || len(data) > maxRequestBytes*3/4 {
		return "", false
	}
	media := http.DetectContentType(data)
	switch media {
	case "image/png", "image/jpeg", "image/webp":
		return "data:" + media + ";base64," + base64.StdEncoding.EncodeToString(data), true
	default:
		return "", false
	}
}
