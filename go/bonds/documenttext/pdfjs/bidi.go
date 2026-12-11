// Adapted from PDF.js bidirectional text ordering, copyright 2024 Mozilla Foundation.
// Licensed under the Apache License, Version 2.0.

package pdfjs

import (
	"slices"
	"strings"
	"unicode/utf16"

	"golang.org/x/text/unicode/bidi"
)

func orderBidirectionalText(text string) string {
	if !strings.ContainsFunc(text, func(r rune) bool { return rightToLeft(bidiClass(r)) }) {
		return text
	}
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		lines[i] = orderLine(line)
	}
	return strings.Join(lines, "\n")
}

func bidiClass(r rune) bidi.Class {
	properties, _ := bidi.LookupRune(r)
	switch class := properties.Class(); class {
	case bidi.R, bidi.AL, bidi.AN, bidi.EN, bidi.NSM, bidi.ES, bidi.CS, bidi.ET, bidi.WS, bidi.ON:
		return class
	default:
		return bidi.L
	}
}

func rightToLeft(class bidi.Class) bool {
	return class == bidi.R || class == bidi.AL || class == bidi.AN
}

func orderLine(line string) string {
	characters := []rune(line)
	classes := make([]bidi.Class, len(characters))
	width, rtlWidth := 0, 0
	for index, character := range characters {
		units := utf16.RuneLen(character)
		classes[index] = bidiClass(character)
		width += units
		if rightToLeft(classes[index]) {
			rtlWidth += units
		}
	}
	if rtlWidth == 0 {
		return line
	}
	// PDF.js chooses a base direction from the proportion of RTL characters.
	direction, base := bidi.L, uint8(0)
	if width <= 4 || rtlWidth*10 >= width*3 {
		direction, base = bidi.R, 1
	}
	resolveWeakTypes(classes, direction)
	resolveNeutralTypes(classes, direction)
	levels := make([]uint8, len(classes))
	for index, class := range classes {
		levels[index] = base
		if base == 0 && class == bidi.R || base == 1 && class != bidi.R {
			levels[index]++
		} else if base == 0 && (class == bidi.AN || class == bidi.EN) {
			levels[index] += 2
		}
	}
	for level := uint8(2); level > 0; level-- {
		for start := 0; start < len(levels); {
			if levels[start] < level {
				start++
				continue
			}
			end := start + 1
			for end < len(levels) && levels[end] >= level {
				end++
			}
			slices.Reverse(characters[start:end])
			start = end
		}
	}
	characters = slices.DeleteFunc(characters, func(r rune) bool { return r == '<' || r == '>' })
	return string(characters)
}

// Resolve numeric and combining types before applying the embedding levels.
func resolveWeakTypes(classes []bidi.Class, direction bidi.Class) {
	previous, strong := direction, direction
	for index, class := range classes {
		if class == bidi.NSM {
			class = previous
		}
		previous = class
		switch class {
		case bidi.EN:
			if strong == bidi.AL {
				class = bidi.AN
			}
		case bidi.AL, bidi.R, bidi.L:
			strong = class
			if class == bidi.AL {
				class = bidi.R
			}
		}
		classes[index] = class
	}
	for index := 1; index+1 < len(classes); index++ {
		left, class, right := classes[index-1], classes[index], classes[index+1]
		if left == right && (left == bidi.EN && (class == bidi.ES || class == bidi.CS) || left == bidi.AN && class == bidi.CS) {
			classes[index] = left
		}
	}
	for index, class := range classes {
		if class != bidi.EN {
			continue
		}
		for adjacent := index - 1; adjacent >= 0 && classes[adjacent] == bidi.ET; adjacent-- {
			classes[adjacent] = bidi.EN
		}
		for adjacent := index + 1; adjacent < len(classes) && classes[adjacent] == bidi.ET; adjacent++ {
			classes[adjacent] = bidi.EN
		}
	}
	strong = direction
	for index, class := range classes {
		switch class {
		case bidi.ES, bidi.ET, bidi.CS, bidi.WS:
			classes[index] = bidi.ON
		case bidi.L, bidi.R:
			strong = class
		case bidi.EN:
			if strong == bidi.L {
				classes[index] = bidi.L
			}
		}
	}
}

func resolveNeutralTypes(classes []bidi.Class, direction bidi.Class) {
	left := direction
	for start := 0; start < len(classes); {
		if classes[start] != bidi.ON {
			left = numericDirection(classes[start])
			start++
			continue
		}
		end := start + 1
		for end < len(classes) && classes[end] == bidi.ON {
			end++
		}
		right := direction
		if end < len(classes) {
			right = numericDirection(classes[end])
		}
		resolved := direction
		if left == right {
			resolved = left
		}
		for index := start; index < end; index++ {
			classes[index] = resolved
		}
		start = end
	}
}

func numericDirection(class bidi.Class) bidi.Class {
	if class == bidi.AN || class == bidi.EN {
		return bidi.R
	}
	return class
}
