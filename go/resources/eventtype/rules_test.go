package eventtype

import (
	"errors"
	"strings"
	"testing"
)

func TestEventTypePublicSlotsAndEnums(t *testing.T) {
	for _, kind := range []LocationKind{Video, Phone, InPerson, Custom} {
		if !kind.Valid() {
			t.Fatal("an exported event location kind failed validation")
		}
	}
	if LocationKind("go-invalid").Valid() || !ValidSlug("go-meeting-1") || ValidSlug("Go Meeting") || ValidSlug(strings.Repeat("a", 81)) {
		t.Fatal("event kind or slug policy diverged from the public schema")
	}
	const date = "2026-12-07"
	rules := []Rule{
		{RuleInput: RuleInput{DayOfWeek: 1, StartMinute: 600, EndMinute: 606}},
		{RuleInput: RuleInput{DayOfWeek: 2, StartMinute: 600, EndMinute: 606}},
	}
	slots, err := GenerateSlots(date, 1, 1, 1, rules)
	if err != nil || len(slots) != 2 || slots[0] != (Slot{Start: "2026-12-07T10:00:00.000Z", End: "2026-12-07T10:01:00.000Z", Available: true}) ||
		slots[1].Start != "2026-12-07T10:03:00.000Z" {
		t.Fatal("typed slots did not preserve the TypeScript date, duration and buffer algorithm")
	}
	if _, err := GenerateSlots(date, 0, 0, 0, rules); !errors.Is(err, ErrInput) {
		t.Fatal("zero-minute slot did not fail fast")
	}
	if impossible, err := GenerateSlots(date, 1500, 0, 0, rules); err != nil || impossible == nil || len(impossible) != 0 {
		t.Fatal("an impossible positive duration did not produce the public empty array")
	}
}
