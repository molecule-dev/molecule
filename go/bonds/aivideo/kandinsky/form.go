package kandinsky

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"mime/multipart"
	"net/textproto"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/aivideo/internal/frameimage"
	"github.com/molecule-dev/molecule/go/core/aivideo"
)

func IsDistilled(model string) bool { return strings.Contains(strings.ToLower(model), "-distill") }
func finite(number float64) bool    { return !math.IsNaN(number) && !math.IsInf(number, 0) }

// Dimension snaps to the model's 16-pixel grid.
func Dimension(value float64) (int, error) {
	if !finite(value) || value > float64(1<<30) {
		return 0, badInput()
	}
	if value <= DimensionMultiple {
		return DimensionMultiple, nil
	}
	return int(math.Floor(value/DimensionMultiple+0.5)) * DimensionMultiple, nil
}

// FramesForDuration snaps to the model's 1+4k frame grid.
func FramesForDuration(seconds, fps float64) (int64, error) {
	if !finite(seconds) || !finite(fps) {
		return 0, badInput()
	}
	if fps <= 0 {
		fps = DefaultFPS
	}
	target := seconds * fps
	if !finite(target) || target > (1<<53)-1 {
		return 0, badInput()
	}
	target = max(1, math.Floor(target+0.5))
	return 1 + 4*int64(math.Floor((target-1)/4+0.5)), nil
}

func iso(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var original string
	if json.Unmarshal(raw, &original) == nil && strings.TrimSpace(original) != "" {
		return original
	}
	var seconds float64
	if json.Unmarshal(raw, &seconds) != nil || !finite(seconds) || math.Abs(seconds) > 8.64e12 {
		return ""
	}
	value := time.UnixMilli(int64(seconds * 1000)).UTC()
	if year := value.Year(); year < 0 || year > 9999 {
		return fmt.Sprintf("%+07d%s", year, value.Format("-01-02T15:04:05.000Z"))
	}
	return value.Format("2006-01-02T15:04:05.000Z")
}

var sizePattern = regexp.MustCompile(`^[0-9]+x[0-9]+$`)

func targetSize(input aivideo.GenerateParams) (string, error) {
	if input.Resolution != "" {
		if len(input.Resolution) > 32 || !sizePattern.MatchString(input.Resolution) {
			return "", badInput()
		}
		return input.Resolution, nil
	}
	if input.Width == 0 && input.Height == 0 {
		return DefaultSize, nil
	}
	width, height := input.Width, input.Height
	if width == 0 {
		width = 864
	}
	if height == 0 {
		height = 480
	}
	width, err := Dimension(float64(width))
	if err != nil {
		return "", err
	}
	height, err = Dimension(float64(height))
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%dx%d", width, height), nil
}

func form(params aivideo.GenerateParams, model string) ([]byte, string, error) {
	if len(params.Prompt) > 1<<20 || len(params.NegativePrompt) > 1<<20 || strings.TrimSpace(params.Prompt) == "" ||
		strings.TrimSpace(model) == "" || len(model) > 1024 {
		return nil, "", badInput()
	}
	for _, number := range []*float64{params.FPS, params.DurationSeconds, params.GuidanceScale} {
		if number != nil && !finite(*number) {
			return nil, "", badInput()
		}
	}
	distilled := IsDistilled(model)
	if distilled && params.GuidanceScale != nil && *params.GuidanceScale != DistilledGuidance {
		return nil, "", badInput()
	}
	size, err := targetSize(params)
	if err != nil {
		return nil, "", err
	}
	var payload bytes.Buffer
	writer := multipart.NewWriter(&payload)
	fields := [][2]string{{"model", model}, {"prompt", params.Prompt}, {"size", size}}
	if params.NegativePrompt != "" {
		fields = append(fields, [2]string{"negative_prompt", params.NegativePrompt})
	}
	fps := float64(DefaultFPS)
	if params.FPS != nil {
		fps = *params.FPS
		fields = append(fields, [2]string{"fps", strconv.FormatFloat(fps, 'g', -1, 64)})
	}
	if params.DurationSeconds != nil {
		frames, err := FramesForDuration(*params.DurationSeconds, fps)
		if err != nil {
			return nil, "", err
		}
		fields = append(fields, [2]string{"num_frames", strconv.FormatInt(frames, 10)})
	}
	if params.Steps != nil {
		fields = append(fields, [2]string{"num_inference_steps", strconv.Itoa(*params.Steps)})
	} else if distilled {
		fields = append(fields, [2]string{"num_inference_steps", strconv.Itoa(DistilledSteps)})
	}
	if params.GuidanceScale != nil {
		fields = append(fields, [2]string{"guidance_scale", strconv.FormatFloat(*params.GuidanceScale, 'g', -1, 64)})
	} else if distilled {
		fields = append(fields, [2]string{"guidance_scale", strconv.Itoa(DistilledGuidance)})
	}
	if params.Seed != nil {
		fields = append(fields, [2]string{"seed", strconv.FormatInt(*params.Seed, 10)})
	}
	if params.GenerateAudio != nil {
		fields = append(fields, [2]string{"sample_audio", strconv.FormatBool(*params.GenerateAudio)})
	}
	for _, field := range fields {
		if err := writer.WriteField(field[0], field[1]); err != nil {
			return nil, "", badInput()
		}
	}
	if params.Image != nil {
		img, mimeType, extension, err := frameimage.Decode(*params.Image)
		if err != nil {
			return nil, "", badInput()
		}
		headers := make(textproto.MIMEHeader)
		headers.Set("Content-Disposition", `form-data; name="input_reference"; filename="first-frame.`+extension+`"`)
		headers.Set("Content-Type", mimeType)
		part, err := writer.CreatePart(headers)
		if err != nil {
			return nil, "", badInput()
		}
		if _, err := part.Write(img); err != nil {
			return nil, "", badInput()
		}
	}
	if err := writer.Close(); err != nil {
		return nil, "", badInput()
	}
	return payload.Bytes(), writer.FormDataContentType(), nil
}
