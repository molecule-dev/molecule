package ragqa

import (
	"errors"
	"strings"
	"unicode/utf8"
)

var ErrChunking = errors.New("RAG chunking: invalid text or chunk options")

type ChunkOptions struct {
	MaxChars         int
	Overlap          *int
	PreferParagraphs *bool
}

// ChunkText uses character boundaries and prefers a paragraph or sentence
// boundary after the halfway point. Each chunk remains valid UTF-8.
func ChunkText(text string, options ChunkOptions) ([]string, error) {
	maximum := options.MaxChars
	if maximum == 0 {
		maximum = 1000
	}
	overlap := min(200, maximum/5)
	if options.Overlap != nil {
		overlap = *options.Overlap
	}
	if maximum < 1 || maximum > 100_000 || overlap < 0 || overlap >= maximum || !utf8.ValidString(text) || len(text) > 4<<20 {
		return nil, ErrChunking
	}
	if strings.TrimSpace(text) == "" {
		return []string{}, nil
	}
	characters := []rune(text)
	if len(characters) <= maximum {
		return []string{text}, nil
	}
	paragraphs := options.PreferParagraphs == nil || *options.PreferParagraphs
	chunks := make([]string, 0, min(1000, 1+len(characters)/maximum))
	for cursor := 0; cursor < len(characters); {
		end := min(cursor+maximum, len(characters))
		if end < len(characters) {
			paragraph, sentence := -1, -1
			for i := end - 1; i > cursor+maximum/2; i-- {
				if paragraphs && characters[i] == '\n' && characters[i+1] == '\n' {
					paragraph = i
					break
				}
				if sentence < 0 && (characters[i] == '.' || characters[i] == '!' || characters[i] == '?') && characters[i+1] == ' ' {
					sentence = i + 1
				}
			}
			if paragraph >= 0 {
				end = paragraph
			} else if sentence >= 0 {
				end = sentence
			}
		}
		if chunk := strings.TrimSpace(string(characters[cursor:end])); chunk != "" {
			chunks = append(chunks, chunk)
			if len(chunks) > 1000 {
				return nil, ErrChunking
			}
		}
		if end == len(characters) {
			break
		}
		cursor = max(end-overlap, cursor+1)
	}
	return chunks, nil
}
