package aitools

import "unicode"

var regexAfterChars = map[rune]bool{
	0:   true,
	'(': true,
	'[': true,
	'{': true,
	',': true,
	';': true,
	':': true,
	'=': true,
	'!': true,
	'&': true,
	'|': true,
	'?': true,
	'+': true,
	'-': true,
	'*': true,
	'%': true,
	'^': true,
	'~': true,
	'<': true,
	'>': true,
	'}': true,
}

type sourceMaskMode int

const (
	sourceModeCode sourceMaskMode = iota
	sourceModeLine
	sourceModeBlock
	sourceModeTemplate
	sourceModeString
	sourceModeRegex
)

type sourceMaskFrame struct {
	mode    sourceMaskMode
	braces  int
	quote   rune
	keep    bool
	inClass bool
}

// CodeWithModuleSpecifiers blanks every comment, string literal, template literal,
// and regex literal in source to spaces while preserving offsets, newlines, and
// static module specifiers (`from '...'`, `import '...'`, `require('...')`, `import('...')`).
func CodeWithModuleSpecifiers(source string) string {
	runes := []rune(source)
	out := make([]rune, len(runes))
	copy(out, runes)

	blank := func(from, to int) {
		if to > len(out) {
			to = len(out)
		}
		for i := from; i < to; i++ {
			if out[i] != '\n' {
				out[i] = ' '
			}
		}
	}

	stack := []sourceMaskFrame{{mode: sourceModeCode, braces: 0}}
	top := func() *sourceMaskFrame { return &stack[len(stack)-1] }

	var lastCode rune
	lastWord := ""
	word := ""

	specifierAhead := func() bool {
		return (lastWord == "from" && lastCode == 'm') ||
			(lastWord == "import" && lastCode == 't') ||
			((lastWord == "require" || lastWord == "import") && lastCode == '(')
	}

	isWordRune := func(r rune) bool {
		return (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '$'
	}
	isASCIIAlpha := func(r rune) bool {
		return (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z')
	}

	i := 0
	for i < len(runes) {
		frame := top()
		ch := runes[i]
		var next rune
		if i+1 < len(runes) {
			next = runes[i+1]
		}

		switch frame.mode {
		case sourceModeCode:
			if ch == '/' && next == '/' {
				stack = append(stack, sourceMaskFrame{mode: sourceModeLine})
				blank(i, i+2)
				i += 2
				continue
			}
			if ch == '/' && next == '*' {
				stack = append(stack, sourceMaskFrame{mode: sourceModeBlock})
				blank(i, i+2)
				i += 2
				continue
			}
			if ch == '\'' || ch == '"' {
				keep := specifierAhead()
				stack = append(stack, sourceMaskFrame{mode: sourceModeString, quote: ch, keep: keep})
				if !keep {
					out[i] = ' '
				}
				i++
				continue
			}
			if ch == '`' {
				stack = append(stack, sourceMaskFrame{mode: sourceModeTemplate})
				out[i] = ' '
				i++
				continue
			}
			if ch == '/' && regexAfterChars[lastCode] {
				stack = append(stack, sourceMaskFrame{mode: sourceModeRegex})
				out[i] = ' '
				i++
				continue
			}
			if frame.braces > 0 {
				if ch == '{' {
					frame.braces++
				} else if ch == '}' {
					frame.braces--
					if frame.braces == 0 {
						stack = stack[:len(stack)-1]
						out[i] = ' '
						i++
						continue
					}
				}
			}
			if isWordRune(ch) {
				word += string(ch)
			} else if word != "" {
				lastWord = word
				word = ""
			}
			if !unicode.IsSpace(ch) {
				lastCode = ch
			}
			i++
		case sourceModeLine:
			if ch == '\n' {
				stack = stack[:len(stack)-1]
				i++
				continue
			}
			out[i] = ' '
			i++
		case sourceModeBlock:
			if ch == '*' && next == '/' {
				blank(i, i+2)
				stack = stack[:len(stack)-1]
				i += 2
				continue
			}
			if ch != '\n' {
				out[i] = ' '
			}
			i++
		case sourceModeString:
			if ch == '\\' {
				if !frame.keep {
					blank(i, i+2)
				}
				i += 2
				continue
			}
			if ch == frame.quote {
				if !frame.keep {
					out[i] = ' '
				}
				stack = stack[:len(stack)-1]
				lastCode = 'x'
				i++
				continue
			}
			if !frame.keep && ch != '\n' {
				out[i] = ' '
			}
			i++
		case sourceModeTemplate:
			if ch == '\\' {
				blank(i, i+2)
				i += 2
				continue
			}
			if ch == '`' {
				out[i] = ' '
				stack = stack[:len(stack)-1]
				lastCode = 'x'
				i++
				continue
			}
			if ch == '$' && next == '{' {
				blank(i, i+2)
				stack = append(stack, sourceMaskFrame{mode: sourceModeCode, braces: 1})
				lastCode = '{'
				i += 2
				continue
			}
			if ch != '\n' {
				out[i] = ' '
			}
			i++
		case sourceModeRegex:
			if ch == '\\' {
				blank(i, i+2)
				i += 2
				continue
			}
			if ch == '[' {
				frame.inClass = true
			} else if ch == ']' {
				frame.inClass = false
			} else if ch == '/' && !frame.inClass {
				out[i] = ' '
				stack = stack[:len(stack)-1]
				lastCode = 'x'
				i++
				for i < len(runes) && isASCIIAlpha(runes[i]) {
					out[i] = ' '
					i++
				}
				continue
			}
			if ch != '\n' {
				out[i] = ' '
			}
			i++
		}
	}
	return string(out)
}
