package wiretext

import "unicode/utf16"

// Prefix bounds UTF-16 wire lengths while keeping a valid UTF-8 rune boundary.
func Prefix(text string, limit int) (prefix string, truncated bool) {
	for index, codepoint := range text {
		limit -= utf16.RuneLen(codepoint)
		if limit < 0 {
			return text[:index], true
		}
	}
	return text, false
}
