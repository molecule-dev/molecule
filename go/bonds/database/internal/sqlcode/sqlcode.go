// Package sqlcode walks executable SQL outside literals, identifiers and comments.
package sqlcode

import (
	"iter"
	"strings"
)

// Span is an uninterrupted region of SQL.
type Span struct {
	Text   string
	Offset int
	Code   bool
}

// Spans splits SQL without changing any bytes.
func Spans(text string) iter.Seq[Span] {
	return func(yield func(Span) bool) {
		start := 0
		for i := 0; i < len(text); {
			end := protectedEnd(text, i)
			if end == i {
				i++
				continue
			}
			if i > start && !yield(Span{Text: text[start:i], Offset: start, Code: true}) {
				return
			}
			if !yield(Span{Text: text[i:end], Offset: i}) {
				return
			}
			i, start = end, end
		}
		if start < len(text) {
			yield(Span{Text: text[start:], Offset: start, Code: true})
		}
	}
}

// IdentifierByte reports whether a byte can continue an unquoted identifier.
func IdentifierByte(c byte) bool {
	return c == '$' || c == '_' || c >= 128 || c >= '0' && c <= '9' ||
		c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

func protectedEnd(text string, i int) int {
	switch text[i] {
	case '\'', '"', 96:
		delimiter := text[i]
		escaped := delimiter == '\'' && i > 0 && (text[i-1] == 'e' || text[i-1] == 'E') &&
			(i == 1 || !IdentifierByte(text[i-2]))
		for j := i + 1; j < len(text); j++ {
			if escaped && text[j] == '\\' {
				j++
				continue
			}
			if text[j] == delimiter {
				if j+1 < len(text) && text[j+1] == delimiter {
					j++
					continue
				}
				return j + 1
			}
		}
		return len(text)
	case '[':
		if i+1 < len(text) && text[i+1] == ']' {
			return i
		}
		return until(text, i+1, "]")
	case '-':
		if strings.HasPrefix(text[i:], "--") {
			return until(text, i+2, "\n")
		}
	case '/':
		if strings.HasPrefix(text[i:], "/*") {
			return blockCommentEnd(text, i+2)
		}
	case '$':
		if i == 0 || !IdentifierByte(text[i-1]) {
			for j := i + 1; j < len(text); j++ {
				c := text[j]
				if c == '$' {
					return until(text, j+1, text[i:j+1])
				}
				if !IdentifierByte(c) || j == i+1 && c >= '0' && c <= '9' {
					break
				}
			}
		}
	}
	return i
}

func until(text string, start int, delimiter string) int {
	i := strings.Index(text[start:], delimiter)
	if i < 0 {
		return len(text)
	}
	return start + i + len(delimiter)
}

func blockCommentEnd(text string, start int) int {
	depth := 1
	for i := start; i+1 < len(text); i++ {
		switch text[i : i+2] {
		case "/*":
			depth++
			i++
		case "*/":
			depth--
			if depth == 0 {
				return i + 2
			}
			i++
		}
	}
	return len(text)
}
