package i18n

import (
	"testing"
	"time"
)

func TestLocaleListAndRelativeTime(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	for _, fixture := range []struct {
		locale, relative, list string
		shift                  time.Duration
		unit                   RelativeUnit
	}{
		{"en", "in 2 days", "Alice, Ben, Carla, and Dina", 48 * time.Hour, ""},
		{"fr", "il y a 2 heures", "Alice, Ben, Carla et Dina", -2 * time.Hour, ""},
		{"ru", "5 часов назад", "Alice, Ben, Carla и Dina", -5 * time.Hour, Hour},
		{"be", "21 секунду таму", "Alice, Ben, Carla і Dina", -21 * time.Second, Second},
		{"ja", "来週", "Alice、Ben、Carla、Dina", 7 * 24 * time.Hour, Week},
	} {
		translator := NewMemory(fixture.locale)
		got, err := translator.FormatRelativeTime(now.Add(fixture.shift), RelativeTimeOptions{Now: now, Unit: fixture.unit})
		if err != nil || got != fixture.relative {
			t.Errorf("%s relative time = %q, want %q (%v)", fixture.locale, got, fixture.relative, err)
		}
		if got := translator.FormatList([]string{"Alice", "Ben", "Carla", "Dina"}, Conjunction); got != fixture.list {
			t.Errorf("%s list = %q, want %q", fixture.locale, got, fixture.list)
		}
	}
	for _, item := range []struct {
		items []string
		style ListType
		want  string
	}{
		{nil, Conjunction, ""}, {[]string{"A"}, Conjunction, "A"}, {[]string{"A", "B"}, Conjunction, "A and B"},
		{[]string{"A", "B", "C"}, Disjunction, "A, B, or C"}, {[]string{"A", "B", "C", "D", "E", "F"}, UnitList, "A, B, C, D, E, F"},
	} {
		if got := FormatList(item.items, "en-US", item.style); got != item.want {
			t.Errorf("English list = %q, want %q", got, item.want)
		}
	}
	if value, err := FormatRelativeTime(now.Add(-24*time.Hour), "en-US", RelativeTimeOptions{Unit: "days", Now: now}); err != nil || value != "yesterday" {
		t.Fatal("relative date did not use the locale's fixed form")
	}
	if _, err := FormatRelativeTime(now, "en-US", RelativeTimeOptions{Unit: "invalid"}); err == nil {
		t.Fatal("unknown relative-time unit did not fail explicitly")
	}
	if value, err := FormatRelativeTime(now.Add(89550*time.Millisecond), "en", RelativeTimeOptions{Now: now}); err != nil || value != "in 2 minutes" {
		t.Fatal("automatic relative time did not round the initial seconds")
	}
}

func TestLocaleConjunctionContext(t *testing.T) {
	for _, item := range []struct {
		locale, last, want string
		kind               ListType
	}{
		{"es", "Ignacio", "A e Ignacio", Conjunction}, {"es", "hielo", "A y hielo", Conjunction},
		{"es", "11", "A u 11", Disjunction}, {"es", "11.000", "A o 11.000", Disjunction},
		{"he", "דוד", "A ודוד", Conjunction}, {"he", "Dina", "A ו-Dina", Conjunction},
	} {
		if got := FormatList([]string{"A", item.last}, item.locale, item.kind); got != item.want {
			t.Errorf("%s conditional list: got %q, want %q", item.locale, got, item.want)
		}
	}
}
