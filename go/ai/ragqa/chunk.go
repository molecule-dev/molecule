package ragqa

import (
	"errors"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

var ErrChunking = errors.New("RAG chunking: invalid text or chunk options")

const maxDocumentChunks = 1000

type ChunkOptions struct {
	MaxChars         int
	Overlap          *int
	PreferParagraphs *bool
}

// ChunkText measures size and overlap in UTF-16 units, as the API does.
// Splitting preserves whole Unicode characters, and indexing work is bounded.
func ChunkText(text string, options ChunkOptions) ([]string, error) {
	maximum := options.MaxChars
	if maximum == 0 {
		maximum = 1000
	}
	overlap := 200
	if options.Overlap != nil {
		overlap = *options.Overlap
	}
	if maximum < 1 || maximum > 100_000 || overlap < 0 || !utf8.ValidString(text) || len(text) > 4<<20 {
		return nil, ErrChunking
	}
	characters := utf16.Encode([]rune(text))
	if len(characters) <= maximum {
		return []string{text}, nil
	}
	if trimText(text) == "" {
		return []string{}, nil
	}
	paragraphs := options.PreferParagraphs == nil || *options.PreferParagraphs
	chunks := make([]string, 0, min(maxDocumentChunks, 1+len(characters)/maximum))
	const maxScanUnits = 8 << 20
	for cursor, scanned, steps := 0, 0, 0; cursor < len(characters); steps++ {
		end := min(cursor+maximum, len(characters))
		scanned += end - cursor
		if steps >= maxDocumentChunks || scanned > maxScanUnits {
			return nil, ErrChunking
		}
		if end < len(characters) {
			paragraph, sentence := -1, -1
			for i := min(end, len(characters)-2); i > cursor+maximum/2; i-- {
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
			if breaksCharacter(characters, end) {
				end--
				if end == cursor {
					end += 2
				}
			}
		}
		if chunk := trimText(string(utf16.Decode(characters[cursor:end]))); chunk != "" {
			chunks = append(chunks, chunk)
		}
		if end == len(characters) {
			break
		}
		cursor = max(end-overlap, cursor+1)
		if breaksCharacter(characters, cursor) {
			cursor++
		}
	}
	return chunks, nil
}

func breaksCharacter(characters []uint16, boundary int) bool {
	return boundary > 0 && boundary < len(characters) &&
		characters[boundary-1] >= 0xD800 && characters[boundary-1] <= 0xDBFF &&
		characters[boundary] >= 0xDC00 && characters[boundary] <= 0xDFFF
}

func trimText(text string) string {
	return strings.TrimFunc(text, func(character rune) bool {
		return (character >= '\t' && character <= '\r') || character == '\uFEFF' ||
			character == '\u2028' || character == '\u2029' || unicode.Is(unicode.Zs, character)
	})
}
