package i18n

import (
	"errors"
	"math"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestMemoryTranslationContract(t *testing.T) {
	translator := NewMemory("")
	if translator.Locale() != "en" || len(translator.Locales()) != 1 || translator.Direction() != "ltr" {
		t.Fatal("default locale is missing")
	}
	if err := translator.AddLocale(LocaleConfig{Code: "fr", Name: "French", NativeName: "Français"}); err != nil {
		t.Fatal(err)
	}
	if err := translator.RegisterLocaleModule(map[string]Translations{
		"en": {"onlyEnglish": "English", "auth.login": "Flat", "auth": Translations{"login": "Nested"}},
		"fr": {"hello": "Salut {{ name }}"}, "zhTW": {"hello": "你好"}, "ar": {"hello": "مرحبًا"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := translator.SetLocale("FR"); err != nil || translator.Locale() != "fr" || !translator.Exists("hello") || translator.Exists("onlyEnglish") {
		t.Fatal("locale selection and exact existence diverged")
	}
	if err := translator.SetLocale("it"); !errors.Is(err, ErrUnknownLocale) || translator.Locale() != "fr" {
		t.Fatal("unknown locale changed the application locale")
	}
	for _, item := range []struct{ key, language, want string }{
		{"hello", "fr-CA", "Salut Go"}, {"hello", "zh-TW", "你好"}, {"onlyEnglish", "de", "English"}, {"auth.login", "en", "Flat"},
	} {
		got := Translate(translator, item.key, map[string]any{"name": "Go"}, Options{Languages: []string{item.language}})
		if got != item.want {
			t.Errorf("key %q in %s returned %q, want %q", item.key, item.language, got, item.want)
		}
	}
	empty := ""
	if Translate(translator, "missing", nil, Options{DefaultValue: &empty}) != "" ||
		Translate(nil, "missing", map[string]any{"value": 42}, Options{Fallback: "Number {{ value }}"}) != "Number 42" {
		t.Fatal("translation fallback semantics diverged")
	}
	stamp := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	if got := Interpolate("Date {{ date }} {{ missing }}", map[string]any{"date": stamp}); got != "Date 12/8/2026 {{missing}}" {
		t.Fatal("translation interpolation lost the date or unknown placeholder")
	}
	if err := translator.SetLocale("ar"); err != nil || translator.Direction() != "rtl" {
		t.Fatal("Arabic text direction did not resolve")
	}
	var primary, secondary bond.Registry
	if err := SetProvider(&primary, translator); err != nil {
		t.Fatal(err)
	}
	if retrieved, ok := GetProvider(&primary); !ok || retrieved != translator {
		t.Fatal("application could not retrieve its translator")
	}
	if _, ok := GetProvider(&secondary); ok {
		t.Fatal("translator leaked into a different application registry")
	}
}

func TestLocaleConfigurationWithTranslations(t *testing.T) {
	translator := NewMemory("en")
	translations := Translations{"greeting": "Salut"}
	if err := translator.AddLocale(LocaleConfig{Code: "fr", Name: "French", Translations: translations}); err != nil {
		t.Fatal(err)
	}
	translations["greeting"] = "outside mutation"
	locales := translator.Locales()
	locales[1].Translations["greeting"] = "snapshot mutation"
	if text, ok := translator.Match("greeting", "fr"); !ok || text != "Salut" || translator.Locales()[1].Translations["greeting"] != "Salut" {
		t.Fatal("locale configuration did not retain private ownership of its translations")
	}
}

func TestPluralTranslationPrefersLocaleVariant(t *testing.T) {
	translator := NewMemory("en")
	if err := translator.AddTranslations("en", Translations{
		"item": "an item", "item_one": "{{count}} item", "item_other": "{{count}} items",
	}, ""); err != nil {
		t.Fatal(err)
	}
	if err := translator.AddTranslations("ru", Translations{
		"item": "предмет", "item_few": "{{count}} предмета", "item_other": "{{count}} предметов",
	}, ""); err != nil {
		t.Fatal(err)
	}
	one, two := 1.0, 2.0
	if got := Translate(translator, "item", nil, Options{Count: &one}); got != "1 item" {
		t.Fatal("the base translation hid the plural form")
	}
	if got := Translate(translator, "item", nil, Options{Count: &two, Languages: []string{"ru-RU"}}); got != "2 предмета" {
		t.Fatal("the regional language lost its cardinal category")
	}
	if got := Translate(translator, "missing", nil, Options{Count: &two, Fallback: "{{count}} missing"}); got != "2 missing" {
		t.Fatal("missing plural translation lost fallback interpolation")
	}
}

func TestDefaultTranslationProviderIsAppScoped(t *testing.T) {
	var first, second bond.Registry
	fallback, err := DefaultProvider(&first)
	if err != nil {
		t.Fatal(err)
	}
	if found, ok := GetProvider(&first); !ok || found != fallback {
		t.Fatal("the application lost its fallback provider")
	}
	if _, ok := GetProvider(&second); ok {
		t.Fatal("the translation fallback leaked across applications")
	}
	one := "single"
	if rule := (PluralRule{One: &one, Other: "many"}); rule.Select(1, "en") != "single" || rule.Select(3, "en") != "many" {
		t.Fatal("typed plural rule lost its configured or default form")
	}
}

func TestTranslationMergeOwnershipAndConcurrency(t *testing.T) {
	translator := NewMemory("en")
	nested := Translations{"first": "first", "__proto__": "blocked"}
	if err := translator.AddTranslations("en", Translations{"path": nested}, "app"); err != nil {
		t.Fatal(err)
	}
	nested["first"] = "unexpected mutation"
	if err := translator.AddTranslations("en", Translations{"path": Translations{"second": "second"}}, "app"); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"first", "second"} {
		if got, ok := translator.Match("app.path." + key); !ok || got != key {
			t.Fatal("nested merge did not preserve existing values and ownership")
		}
	}
	if _, ok := translator.Match("app.path.__proto__"); ok {
		t.Fatal("reserved translation key was installed")
	}
	if err := translator.RegisterLocaleModule(map[string]Translations{"de": {"ok": "German"}, "fr": {"bad": 5}}); err == nil {
		t.Fatal("module accepted a non-text translation")
	}
	if err := translator.SetLocale("de"); !errors.Is(err, ErrUnknownLocale) {
		t.Fatal("invalid module partially installed another locale")
	}
	var group sync.WaitGroup
	for range 12 {
		group.Go(func() {
			translator.Add("fr", map[string]string{"app.key": "value"})
			_, _ = translator.Match("app.key", "fr")
			_ = translator.Locales()
		})
	}
	group.Wait()
	if value, ok := translator.Match("app.key", "fr"); !ok || value != "value" {
		t.Fatal("concurrent readers or merges lost the registered translation")
	}
}

func TestCLDRPluralForms(t *testing.T) {
	for _, item := range []struct {
		locale string
		count  float64
		want   PluralForm
	}{
		{"en", 1, One}, {"en", 1.4, Other}, {"en", -1, One}, {"en", math.NaN(), Other},
		{"fr", 0, One}, {"ja", 1, Other}, {"ru", 2, Few}, {"ru", 5, Many}, {"ru", 21, One}, {"ru", 1.2, Other},
		{"ar", 0, Zero}, {"ar", 2, Two}, {"ar", 4, Few}, {"ar", 11, Many}, {"ar", 100, Other},
	} {
		if got := GetPluralForm(item.count, item.locale); got != item.want {
			t.Errorf("plural for %s %v is %s, want %s", item.locale, item.count, got, item.want)
		}
	}
}
