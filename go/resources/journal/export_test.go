package journal

import (
	"errors"
	"math"
	"strings"
	"testing"
	"time"
)

func TestJournalMoodScoreHelpers(t *testing.T) {
	for _, test := range []struct {
		value float64
		level Mood
		unit  float64
	}{
		{0, Struggling, 0}, {3, Neutral, 0.5}, {3.25, Neutral, 0.5625},
		{3.5, Good, 0.625}, {6, Radiant, 1}, {math.Inf(1), Radiant, 1},
		{math.NaN(), Neutral, 0.5},
	} {
		if got := LevelByScore(&test.value); got != test.level {
			t.Errorf("LevelByScore(%v) = %s, want %s", test.value, got, test.level)
		}
		if got := NormalizeScore(&test.value); got != test.unit {
			t.Errorf("NormalizeScore(%v) = %v, want %v", test.value, got, test.unit)
		}
	}
	if LevelByScore(nil) != Neutral || NormalizeScore(nil) != 0.5 {
		t.Fatal("an absent score did not produce the neutral mood and midpoint")
	}
}

func TestJournalFormatExportWithoutStore(t *testing.T) {
	stamp := time.Date(2026, time.December, 7, 23, 42, 0, 0, time.FixedZone("go-test", -7200))
	jsonResult, err := FormatExport(nil, "JSON", stamp)
	const emptyJSON = "{\n  \"exported_at\": \"2026-12-08T01:42:00.000Z\",\n  \"records\": []\n}"
	if err != nil || jsonResult.Name != "journal-2026-12-08.json" || string(jsonResult.Body) != emptyJSON {
		t.Fatalf("unexpected empty export %q, %q, %v", jsonResult.Name, jsonResult.Body, err)
	}
	record := ExportRecord{ID: "go-note", Title: `go, "title"`, Mood: Good, Tags: []string{"go-a", "go-b"}, WordCount: 2, Body: "go\nbody"}
	csv, err := FormatExport([]ExportRecord{record}, "csv", stamp)
	if err != nil || !strings.HasSuffix(string(csv.Body), "go-note,,\"go, \"\"title\"\"\",good,go-a|go-b,2,\"go\nbody\"") {
		t.Fatalf("unexpected CSV export %q, %v", csv.Body, err)
	}
	text, err := FormatExport([]ExportRecord{record}, "txt", stamp)
	if err != nil || !strings.Contains(string(text.Body), "GOOD\n## go, \"title\"\n\ngo\nbody\nTags: go-a, go-b\n\n-----\n") {
		t.Fatalf("unexpected text export %q, %v", text.Body, err)
	}
	if _, err := FormatExport(nil, "pdf", stamp); !errors.Is(err, ErrFormat) {
		t.Fatalf("unsupported format returned %v", err)
	}
}

func TestJournalBodyUsesJavaScriptWhitespace(t *testing.T) {
	const body = "\ufeffGo\u2007entry\u0085detail\u2029"
	if parts := words(body); len(parts) != 2 || parts[1] != "entry\u0085detail" {
		t.Fatalf("journal body split differently from JavaScript: %q", parts)
	}
	if snippet := preview(body); snippet != "Go entry\u0085detail" {
		t.Fatalf("journal preview normalization changed the entry: %q", snippet)
	}
}
