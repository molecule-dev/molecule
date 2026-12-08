package i18n

import (
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"

	"golang.org/x/text/language"
)

// Translations maps keys to strings or nested translation dictionaries.
type Translations map[string]any

// LocaleConfig describes a locale available to an application.
type LocaleConfig struct {
	Code         string       `json:"code"`
	Name         string       `json:"name"`
	NativeName   string       `json:"nativeName,omitempty"`
	Direction    string       `json:"direction,omitempty"`
	Translations Translations `json:"translations,omitempty"`
}

var ErrUnknownLocale = errors.New("i18n: locale is not registered")

// Memory stores one application's translations. Lookup and updates are safe to
// use concurrently. Pass preferred languages per request to override its default.
type Memory struct {
	mu          sync.RWMutex
	current     string
	defaultCode string
	locales     map[string]LocaleConfig
	order       []string
	messages    map[string]Translations
}

var _ Formatter = (*Memory)(nil)
var _ PluralProvider = (*Memory)(nil)

// NewMemory creates a standalone provider with an explicit default locale.
func NewMemory(defaultLocale string) *Memory {
	code, err := validLocale(defaultLocale)
	if err != nil {
		defaultLocale, code = "en", "en"
	}
	return &Memory{current: code, defaultCode: code, order: []string{code},
		locales:  map[string]LocaleConfig{code: {Code: defaultLocale, Name: defaultLocale}},
		messages: make(map[string]Translations)}
}

// Locale returns the application default for requests without language preferences.
func (p *Memory) Locale() string {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.locales[p.current].Code
}

// SetLocale selects an already registered application locale.
func (p *Memory) SetLocale(locale string) error {
	code := normalize(locale)
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, ok := p.locales[code]; !ok {
		return ErrUnknownLocale
	}
	p.current = code
	return nil
}

// Locales returns registered metadata in registration order.
func (p *Memory) Locales() []LocaleConfig {
	p.mu.RLock()
	defer p.mu.RUnlock()
	result := make([]LocaleConfig, 0, len(p.order))
	for _, code := range p.order {
		locale := p.locales[code]
		if locale.Translations != nil {
			locale.Translations, _ = cloneTranslations(locale.Translations, 0)
		}
		result = append(result, locale)
	}
	return result
}

// AddLocale registers metadata for an existing or new locale.
func (p *Memory) AddLocale(config LocaleConfig) error {
	code, err := validLocale(config.Code)
	if err != nil {
		return err
	}
	if config.Direction != "" && config.Direction != "ltr" && config.Direction != "rtl" {
		return errors.New("i18n: invalid locale direction")
	}
	if config.Name == "" {
		config.Name = config.Code
	}
	var dictionary Translations
	if config.Translations != nil {
		dictionary, err = cloneTranslations(config.Translations, 0)
		if err != nil {
			return err
		}
		config.Translations, _ = cloneTranslations(dictionary, 0)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.setLocaleConfig(code, config)
	if dictionary != nil {
		p.addTranslations(code, config.Code, dictionary)
	}
	return nil
}

func (p *Memory) setLocaleConfig(code string, config LocaleConfig) {
	if _, ok := p.locales[code]; !ok {
		p.order = append(p.order, code)
	}
	p.locales[code] = config
}

// Add merges a flat dictionary into a locale.
func (p *Memory) Add(locale string, messages map[string]string) {
	data := make(Translations, len(messages))
	for key, value := range messages {
		data[key] = value
	}
	_ = p.AddTranslations(locale, data, "")
}

// AddTranslations merges a dictionary, optionally under a namespace. The input
// is copied before it is installed. Invalid dictionaries leave the locale unchanged.
func (p *Memory) AddTranslations(locale string, messages Translations, namespace string) error {
	code, err := validLocale(locale)
	if err != nil {
		return err
	}
	if protectedKey(namespace) {
		return nil
	}
	private, err := cloneTranslations(messages, 0)
	if err != nil {
		return err
	}
	if namespace != "" {
		private = Translations{namespace: private}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.addTranslations(code, locale, private)
	return nil
}

func (p *Memory) addTranslations(code, locale string, private Translations) {
	if _, ok := p.locales[code]; !ok {
		p.setLocaleConfig(code, LocaleConfig{Code: locale, Name: locale})
	}
	if existing, ok := p.messages[code]; ok {
		mergeTranslations(existing, private)
	} else {
		p.messages[code] = private
	}
}

// RegisterLocaleModule accepts the named dictionaries exported by a locale module.
func (p *Memory) RegisterLocaleModule(module map[string]Translations) error {
	type dictionary struct {
		code, locale string
		messages     Translations
	}
	batch := make([]dictionary, 0, len(module))
	for _, name := range slices.Sorted(maps.Keys(module)) {
		if len(module[name]) == 0 {
			continue
		}
		locale := name
		if locale == "zhTW" {
			locale = "zh-TW"
		}
		code, err := validLocale(locale)
		if err != nil {
			return err
		}
		messages, err := cloneTranslations(module[name], 0)
		if err != nil {
			return err
		}
		batch = append(batch, dictionary{code: code, locale: locale, messages: messages})
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, entry := range batch {
		p.addTranslations(entry.code, entry.locale, entry.messages)
	}
	return nil
}

// Match follows the caller's preference order, each regional base, and the
// application's fallback locale. English is available as a final fallback.
func (p *Memory) Match(key string, languages ...string) (string, bool) {
	return p.match(key, nil, languages)
}

// MatchPlural prefers the locale's cardinal variant and falls back to other, then the base key.
func (p *Memory) MatchPlural(key string, count float64, languages ...string) (string, bool) {
	return p.match(key, &count, languages)
}

func (p *Memory) match(key string, count *float64, languages []string) (string, bool) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	if len(languages) == 0 {
		languages = []string{p.current}
	}
	lookup := func(messages Translations, locale string) (string, bool) {
		if count != nil {
			category := GetPluralForm(*count, locale)
			if text, ok := NestedValue(messages, key+"_"+string(category)); ok && text != "" {
				return text, true
			}
			if text, ok := NestedValue(messages, key+"_other"); ok {
				return text, true
			}
		}
		return NestedValue(messages, key)
	}
	for _, locale := range languages {
		code := normalize(locale)
		if text, ok := lookup(p.messages[code], locale); ok {
			return text, true
		}
		if base, _, regional := strings.Cut(code, "-"); regional {
			if text, ok := lookup(p.messages[base], locale); ok {
				return text, true
			}
		}
	}
	if text, ok := lookup(p.messages[p.defaultCode], languages[0]); ok {
		return text, true
	}
	return lookup(p.messages["en"], languages[0])
}

// Exists reports whether the active locale owns a key.
func (p *Memory) Exists(key string) bool {
	p.mu.RLock()
	defer p.mu.RUnlock()
	_, ok := NestedValue(p.messages[p.current], key)
	return ok
}

// ExistsIn checks a locale dictionary without selecting a fallback.
func (p *Memory) ExistsIn(key, locale string) bool {
	p.mu.RLock()
	defer p.mu.RUnlock()
	_, ok := NestedValue(p.messages[normalize(locale)], key)
	return ok
}

// Languages returns glossary tags with registered dictionaries in lexical order.
func (p *Memory) Languages() []string {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return slices.Sorted(maps.Keys(p.messages))
}

// Direction returns the active locale's text direction.
func (p *Memory) Direction() string {
	p.mu.RLock()
	defer p.mu.RUnlock()
	if direction := p.locales[p.current].Direction; direction != "" {
		return direction
	}
	base, _, _ := strings.Cut(p.current, "-")
	switch base {
	case "ar", "he", "fa", "ur", "ps", "sd", "yi":
		return "rtl"
	default:
		return "ltr"
	}
}

// NestedValue resolves a flat key first, followed by dot-separated descent.
func NestedValue(data Translations, key string) (string, bool) {
	if text, ok := data[key].(string); ok {
		return text, true
	}
	for {
		part, next, nested := strings.Cut(key, ".")
		if !nested {
			text, ok := data[part].(string)
			return text, ok
		}
		switch child := data[part].(type) {
		case Translations:
			data = child
		case map[string]any:
			data = child
		default:
			return "", false
		}
		key = next
	}
}

func cloneTranslations(source Translations, depth int) (Translations, error) {
	if depth > 64 {
		return nil, errors.New("i18n: translation dictionary nesting exceeds 64 levels")
	}
	clone := make(Translations, len(source))
	for key, value := range source {
		if protectedKey(key) {
			continue
		}
		switch value := value.(type) {
		case string:
			clone[key] = value
		case map[string]any:
			nested, err := cloneTranslations(value, depth+1)
			if err != nil {
				return nil, err
			}
			clone[key] = nested
		case Translations:
			nested, err := cloneTranslations(value, depth+1)
			if err != nil {
				return nil, err
			}
			clone[key] = nested
		default:
			return nil, fmt.Errorf("i18n: translation value for %q must be text or a dictionary", key)
		}
	}
	return clone, nil
}

func mergeTranslations(dest, source Translations) {
	for key, incoming := range source {
		current, hasCurrent := dest[key].(Translations)
		child, hasChild := incoming.(Translations)
		if hasCurrent && hasChild {
			mergeTranslations(current, child)
		} else {
			dest[key] = incoming
		}
	}
}

func protectedKey(key string) bool {
	return key == "__proto__" || key == "constructor" || key == "prototype"
}

func validLocale(locale string) (string, error) {
	code := normalize(locale)
	if _, err := language.Parse(code); err != nil {
		return "", errors.New("i18n: invalid locale tag")
	}
	return code, nil
}

func normalize(locale string) string {
	return strings.ToLower(strings.ReplaceAll(strings.TrimSpace(locale), "_", "-"))
}
