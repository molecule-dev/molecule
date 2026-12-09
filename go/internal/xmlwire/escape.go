// Package xmlwire provides shared XML text encoding for wire formats.
package xmlwire

import "strings"

var escape = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&apos;")

// Clean discards characters that the supported XML formats cannot represent.
func Clean(value string) string {
	return strings.Map(func(r rune) rune {
		if r == '\t' || r == '\n' || r == '\r' || r >= 0x20 && r != 0xfffe && r != 0xffff {
			return r
		}
		return -1
	}, value)
}

// Escape encodes XML text and attribute delimiters after cleaning the value.
func Escape(value string) string { return escape.Replace(Clean(value)) }
