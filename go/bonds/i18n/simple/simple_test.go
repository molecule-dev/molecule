package simple_test

import (
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/i18n/simple"
	"github.com/molecule-dev/molecule/go/core/i18n"
)

func TestSimpleBondUsesFallbackAndPreciseThresholds(t *testing.T) {
	language := "fr"
	translator, err := simple.NewWithLocales(language, i18n.LocaleConfig{Code: "en", Translations: i18n.Translations{"flag": "Flag"}})
	if err != nil || translator.Locale() != language || !translator.Exists("flag") {
		t.Fatal("simple bond lost its English fallback")
	}
	if err := translator.SetLocale("en"); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	when := now.Add(59*time.Second + 750*time.Millisecond)
	if value, err := translator.FormatDate(when, i18n.DateFormatOptions{Relative: true, Now: now}); err != nil || value != "in 60 seconds" {
		t.Fatal("simple bond selected a relative time unit after rounding")
	}
}
