package localembedding

import (
	"context"
	"math"
	"os"
	"regexp"
	"strconv"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/internal/embeddingwire"
)

var modelID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}(/[a-zA-Z0-9][a-zA-Z0-9._-]{0,95})?$`)

func ValidModel(name string) bool { return modelID.MatchString(name) }

func ValidText(text string) bool { return len(text) <= 64<<10 && utf8.ValidString(text) }

func TextInput(text string) Input { return Input{Text: &text} }

func StringSetting(value, key, fallback string) string {
	if value != "" {
		return value
	}
	if value = os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func IntegerSetting(value int, key string, fallback int) int {
	if value == 0 {
		value, _ = strconv.Atoi(os.Getenv(key))
	}
	if value <= 0 {
		return fallback
	}
	return value
}

func Batches(ctx context.Context, engine Engine, inputs []Input, batchSize, width int) ([][]float64, error) {
	vectors := make([][]float64, 0, len(inputs))
	for start := 0; start < len(inputs); start += batchSize {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		batch := inputs[start:min(len(inputs), start+batchSize)]
		result, err := engine.Infer(ctx, batch)
		if err != nil {
			return nil, err
		}
		if embeddingwire.Vectors(result, len(batch), width) != nil {
			return nil, ErrWorker
		}
		width = len(result[0])
		if width > 65536 {
			return nil, ErrWorker
		}
		for _, vector := range result {
			for _, element := range vector {
				if math.IsNaN(element) || math.IsInf(element, 0) {
					return nil, ErrWorker
				}
			}
		}
		vectors = append(vectors, result...)
	}
	return vectors, nil
}
