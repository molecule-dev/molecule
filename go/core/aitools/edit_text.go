package aitools

import (
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

var editPunctuation = regexp.MustCompile(` *([,;:{}()\[\]=<>.]) *`)

func normalizeEditLine(line string) string {
	words := strings.FieldsFunc(line, validation.JavaScriptWhitespace)
	return editPunctuation.ReplaceAllString(strings.Join(words, " "), "$1")
}

// findWhitespaceRun accepts a unique contiguous run of complete file lines.
func findWhitespaceRun(content, target string) (int, int, bool) {
	pattern := strings.Split(target, "\n")
	nonblank := false
	for i, line := range pattern {
		pattern[i] = normalizeEditLine(line)
		nonblank = nonblank || pattern[i] != ""
	}
	if !nonblank {
		return 0, 0, false
	}
	fallback := make([]int, len(pattern))
	advance := func(line string, length int) int {
		for length > 0 && pattern[length] != line {
			length = fallback[length-1]
		}
		if pattern[length] == line {
			length++
		}
		return length
	}
	for i := 1; i < len(pattern); i++ {
		fallback[i] = advance(pattern[i], fallback[i-1])
	}
	lines := strings.Split(content, "\n")
	found, length := -1, 0
	for i, line := range lines {
		length = advance(normalizeEditLine(line), length)
		if length == len(pattern) {
			if found >= 0 {
				return 0, 0, false
			}
			found = i + 1 - length
			length = fallback[length-1]
		}
	}
	if found < 0 {
		return 0, 0, false
	}
	start, end := 0, 0
	for _, line := range lines[:found] {
		start += len(line) + 1
	}
	for _, line := range lines[found : found+len(pattern)] {
		end += len(line) + 1
	}
	return start, start + end - 1, true
}
