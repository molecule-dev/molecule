package translatewire

import (
	"strings"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/translation"
	"golang.org/x/text/language"
	"golang.org/x/text/language/display"
)

const modelLanguages = `
af am ar az be bg bn bs ca cs cy da de el en es et eu fa fi fil fr ga gl gu
ha he hi hr hu hy id ig is it ja ka kk km kn ko ky lo lt lv mk ml mn mr ms
mt my nb ne nl pa pl pt pt-BR ro ru si sk sl sq sr sv sw ta te th tr uk ur
uz vi yo zh zh-TW zu`

func LanguageName(code string) string {
	if tag, err := language.Parse(code); err == nil {
		if name := display.English.Tags().Name(tag); name != "" {
			return name
		}
	}
	return code
}

func ModelLanguages() []translation.Language {
	codes := strings.Fields(modelLanguages)
	result := make([]translation.Language, len(codes))
	for index, code := range codes {
		result[index] = translation.Language{Code: code, Name: LanguageName(code)}
	}
	return result
}

// UTF16Units matches the code-unit accounting of the original JavaScript providers.
func UTF16Units(text string) int64 {
	count := int64(utf8.RuneCountInString(text))
	for _, r := range text {
		if r > 0xffff {
			count++
		}
	}
	return count
}
