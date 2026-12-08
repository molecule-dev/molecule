package emailtemplates

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"golang.org/x/net/html"

	"github.com/molecule-dev/molecule/go/core/i18n"
)

var (
	placeholder = regexp.MustCompile(`\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}`)
	scheme      = regexp.MustCompile(`^([a-zA-Z][a-zA-Z0-9+.-]*):`)
	escapeHTML  = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&#39;")
)

// Render resolves translated or fallback text, then fills each variable once in its final context.
func Render(template Template, values Variables, provider i18n.Provider, locale string) Rendered {
	result := Rendered{
		Subject: fillText(translate(provider, template.SubjectKey, template.DefaultSubject, locale), values),
		Text:    fillText(translate(provider, template.TextKey, template.DefaultText, locale), values),
	}
	if template.HTMLKey != "" {
		fallback := template.DefaultHTML
		if fallback == "" {
			fallback = template.DefaultText
		}
		rendered := fillHTML(translate(provider, template.HTMLKey, fallback, locale), values)
		result.HTML = &rendered
	}
	return result
}

func translate(provider i18n.Provider, key, fallback, locale string) string {
	if provider != nil {
		var languages []string
		if locale != "" {
			languages = []string{locale}
		}
		if translated, found := provider.Match(key, languages...); found {
			return translated
		}
	}
	return fallback
}

func fillText(raw string, values Variables) string {
	return writeVariables(raw, values, func(value string, _ int) string { return value })
}

func writeVariables(raw string, values Variables, format func(string, int) string) string {
	var result strings.Builder
	end := 0
	for _, slot := range placeholder.FindAllStringSubmatchIndex(raw, -1) {
		result.WriteString(raw[end:slot[0]])
		result.WriteString(format(shown(values[raw[slot[2]:slot[3]]]), slot[0]))
		end = slot[1]
	}
	result.WriteString(raw[end:])
	return result.String()
}

func shown(value any) string {
	switch field := value.(type) {
	case nil:
		return ""
	case string:
		return field
	case time.Time:
		return field.Local().Format("1/2/2006")
	case *time.Time:
		if field == nil {
			return ""
		}
		return shown(*field)
	case bool, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, float32, float64, json.Number:
		return fmt.Sprint(field)
	default:
		var data bytes.Buffer
		encoder := json.NewEncoder(&data)
		encoder.SetEscapeHTML(false)
		if err := encoder.Encode(value); err != nil {
			return "[object Object]"
		}
		return strings.TrimSuffix(data.String(), "\n")
	}
}

func fillHTML(raw string, values Variables) string {
	if !placeholder.MatchString(raw) {
		return raw
	}
	raw = placeholder.ReplaceAllString(raw, `{{${1}}}`)
	var rendered strings.Builder
	tokens := html.NewTokenizer(strings.NewReader(raw))
	blockedElement, blockedDepth := "", 0
	for {
		kind := tokens.Next()
		fragment := string(tokens.Raw())
		switch kind {
		case html.StartTagToken, html.SelfClosingTagToken:
			name, _ := tokens.TagName()
			tag := string(name)
			blocked := codeTag(tag)
			if kind == html.StartTagToken && blocked && (blockedElement == "" || blockedElement == tag) {
				blockedElement, blockedDepth = tag, blockedDepth+1
			}
			if blockedDepth > 0 || blocked || tag == "meta" || tag == "base" || tag == "link" {
				rendered.WriteString(placeholder.ReplaceAllString(fragment, ""))
				continue
			}
			rendered.WriteString(fillTag(fragment, values))
		case html.EndTagToken:
			name, _ := tokens.TagName()
			if blockedDepth > 0 && string(name) == blockedElement {
				blockedDepth--
				if blockedDepth == 0 {
					blockedElement = ""
				}
			}
			rendered.WriteString(placeholder.ReplaceAllString(fragment, ""))
		case html.TextToken:
			if blockedDepth > 0 {
				rendered.WriteString(placeholder.ReplaceAllString(fragment, ""))
				continue
			}
			rendered.WriteString(writeVariables(fragment, values, func(value string, start int) string {
				before := fragment[:start]
				if strings.LastIndexByte(before, '<') > strings.LastIndexByte(before, '>') {
					return ""
				}
				return escapeHTML.Replace(value)
			}))
		case html.ErrorToken:
			rendered.WriteString(placeholder.ReplaceAllString(fragment, ""))
			return rendered.String()
		default:
			rendered.WriteString(placeholder.ReplaceAllString(fragment, ""))
		}
	}
}

func codeTag(name string) bool {
	switch name {
	case "script", "style", "xmp", "iframe", "noembed", "noframes", "plaintext", "svg", "math":
		return true
	}
	return false
}

func fillTag(raw string, values Variables) string {
	if !placeholder.MatchString(raw) {
		return raw
	}
	var result strings.Builder
	end := 0
	at := 1
	for at < len(raw) && !htmlSpace(raw[at]) && raw[at] != '>' {
		at++
	}
	for at < len(raw) {
		if htmlSpace(raw[at]) || raw[at] == '/' {
			at++
			continue
		}
		if raw[at] == '>' {
			break
		}
		start := at
		for at < len(raw) && !htmlSpace(raw[at]) && !strings.ContainsRune("/=>", rune(raw[at])) {
			at++
		}
		name := strings.ToLower(raw[start:at])
		for at < len(raw) && htmlSpace(raw[at]) {
			at++
		}
		if at == len(raw) || raw[at] != '=' {
			continue
		}
		at++
		for at < len(raw) && htmlSpace(raw[at]) {
			at++
		}
		if at == len(raw) {
			break
		}
		valueStart, quoted := at, raw[at] == '\'' || raw[at] == '"'
		if quoted {
			quote := raw[at]
			at++
			valueStart = at
			for at < len(raw) && raw[at] != quote {
				at++
			}
		} else {
			for at < len(raw) && !htmlSpace(raw[at]) && raw[at] != '>' {
				at++
			}
		}
		if value := raw[valueStart:at]; placeholder.MatchString(value) {
			result.WriteString(placeholder.ReplaceAllString(raw[end:valueStart], ""))
			result.WriteString(fillAttribute(name, value, quoted, values))
			end = at
		}
		if quoted && at < len(raw) {
			at++
		}
	}
	result.WriteString(placeholder.ReplaceAllString(raw[end:], ""))
	return result.String()
}

func htmlSpace(value byte) bool {
	return value == ' ' || value == '\t' || value == '\r' || value == '\n' || value == '\f'
}

func fillAttribute(name, raw string, quoted bool, values Variables) string {
	if name == "style" || name == "srcdoc" || strings.HasPrefix(name, "on") || placeholder.MatchString(name) {
		return placeholder.ReplaceAllString(raw, "")
	}
	switch name {
	case "href", "src", "action", "formaction", "poster", "background", "cite", "longdesc", "usemap", "data", "srcset", "ping", "xlink:href":
		if !allowedAddress(name, html.UnescapeString(fillText(raw, values))) {
			return "#"
		}
	}
	return writeVariables(raw, values, func(value string, _ int) string {
		escaped := escapeHTML.Replace(value)
		if quoted {
			return escaped
		}
		var safe strings.Builder
		for _, char := range escaped {
			if unicode.IsSpace(char) || char == '\ufeff' || char == '`' || char == '=' {
				safe.WriteString("&#" + strconv.Itoa(int(char)) + ";")
			} else {
				safe.WriteRune(char)
			}
		}
		return safe.String()
	})
}

func allowedAddress(attribute, value string) bool {
	if attribute == "ping" {
		for _, address := range strings.Fields(value) {
			if !allowedAddress("href", address) {
				return false
			}
		}
		return true
	}
	if attribute == "srcset" {
		for _, candidate := range strings.Split(value, ",") {
			if fields := strings.Fields(candidate); len(fields) > 0 && !allowedAddress("src", fields[0]) {
				return false
			}
		}
		return true
	}
	compact := strings.Map(func(r rune) rune {
		if r <= ' ' {
			return -1
		}
		return r
	}, value)
	if match := scheme.FindStringSubmatch(compact); match != nil {
		switch strings.ToLower(match[1]) {
		case "http", "https", "mailto", "tel":
			return true
		default:
			return false
		}
	}
	return true
}
