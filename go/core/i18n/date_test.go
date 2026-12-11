package i18n

import (
	"strings"
	"testing"
	"time"
)

func TestLocalizedDateTimeStyles(t *testing.T) {
	for _, item := range []struct {
		locale, timestamp string
		date, clock       DateStyle
		want              string
	}{
		{"en", "2026-12-08T15:04:05Z", Full, Short, "Tuesday, December 8, 2026 at 3:04 PM"},
		{"en-GB", "2026-12-08T15:04:05Z", Short, Full, "08/12/2026, 15:04:05 Coordinated Universal Time"},
		{"fr", "2026-12-08T02:04:05+02:00", Long, Medium, "8 décembre 2026 à 00:04:05"},
		{"ru", "2026-12-08T15:04:05Z", Full, Full, "вторник, 8 декабря 2026 г. в 15:04:05 Всемирное координированное время"},
		{"ja", "2026-12-08T15:04:05Z", Medium, Short, "2026/12/08 15:04"},
		{"fa", "2025-03-20T15:04:05Z", Full, Full, "۱۴۰۳ اسفند ۳۰, پنجشنبه ساعت ۱۵:۰۴:۰۵ (زمان هماهنگ جهانی)"},
		{"fa", "2025-03-21T15:04:05Z", Short, "", "۱۴۰۴/۱/۱"},
		{"th", "2026-12-08T15:04:05Z", Long, Short, "8 ธันวาคม 2569 เวลา 15:04"},
		{"en", "2026-12-08T15:04:05Z", "", "", "12/8/2026"},
		{"en", "0622-03-22T15:04:05Z", Full, "", "Friday, March 22, 622"},
	} {
		when, err := time.Parse(time.RFC3339, item.timestamp)
		if err != nil {
			t.Fatal(err)
		}
		translator := NewMemory(item.locale)
		if got, err := translator.FormatDate(when, DateFormatOptions{DateStyle: item.date, TimeStyle: item.clock}); err != nil || got != item.want {
			t.Errorf("%s date and time got %q, want %q (%v)", item.locale, got, item.want, err)
		}
	}
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	if got, err := FormatDate(now.Add(-24*time.Hour), "en", DateFormatOptions{Relative: true, Now: now}); err != nil || got != "yesterday" {
		t.Fatal("date formatting did not honor relative time")
	}
	if _, err := FormatDate(now, "en", DateFormatOptions{DateStyle: "invalid"}); err == nil {
		t.Fatal("invalid date style was silently accepted")
	}
}

func TestAllEmbeddedDateTimeLayouts(t *testing.T) {
	fixtures := []time.Time{
		time.Date(2006, 11, 9, 15, 4, 5, 0, time.UTC),
		time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC),
		time.Date(2024, 3, 20, 0, 12, 41, 0, time.UTC),
	}
	for locale, formats := range localeFormatData() {
		for layout := range formats.Date.Layouts {
			date, clock, found := strings.Cut(layout, "/")
			if !found {
				t.Fatalf("malformed embedded style %q in %s", layout, locale)
			}
			options := DateFormatOptions{DateStyle: DateStyle(date), TimeStyle: DateStyle(clock)}
			for _, date := range fixtures {
				if output, err := FormatDate(date, locale, options); err != nil || output == "" {
					t.Errorf("%s layout %q returned no date or time (%v)", locale, layout, err)
				}
			}
		}
	}
}
