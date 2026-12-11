package booking_test

import (
	"errors"
	"slices"
	"testing"

	"github.com/molecule-dev/molecule/go/resources/booking"
)

func TestPortableBookingUtilities(t *testing.T) {
	want := []booking.Status{booking.Pending, booking.Confirmed, booking.Cancelled, booking.Completed, booking.NoShow}
	if !slices.Equal(booking.Statuses(), want) {
		t.Fatal("booking state order changed")
	}
	if !booking.Pending.CanTransition(booking.Confirmed) || booking.Pending.CanTransition(booking.Completed) ||
		!booking.Confirmed.CanTransition(booking.NoShow) || booking.NoShow.CanTransition(booking.Confirmed) {
		t.Fatal("lifecycle transition table changed")
	}
	end, err := booking.ComputeEndTime("2026-12-09T10:15:00.123+02:00", 45)
	if err != nil || end != "2026-12-09T09:00:00.123Z" {
		t.Fatalf("booking end time = %q, %v", end, err)
	}
	if _, err := booking.ComputeEndTime("not a date", 45); !errors.Is(err, booking.ErrDate) {
		t.Fatalf("invalid booking date = %v", err)
	}
	if same, err := booking.ComputeEndTime("2026-12-09", 0); err != nil || same != "2026-12-09T00:00:00.000Z" {
		t.Fatalf("zero-duration arithmetic = %s, %v", same, err)
	}
	slots, err := booking.GenerateTimeSlots("2026-12-09", 0, []booking.Booking{
		{Status: booking.Pending, StartTime: "2026-12-09T07:30:00Z", EndTime: "2026-12-09T09:00:00Z"},
		{Status: booking.Cancelled, StartTime: "2026-12-09T09:00:00Z", EndTime: "2026-12-09T10:00:00Z"},
		{Status: booking.Confirmed, StartTime: "2026-12-09T10:00:00Z", EndTime: "2026-12-09T11:00:00Z"},
		{Status: booking.Confirmed, StartTime: "invalid", EndTime: "invalid"},
	})
	if err != nil || len(slots) != 12 || slots[0].StartTime != "2026-12-09T08:00:00.000Z" ||
		slots[11].EndTime != "2026-12-09T20:00:00.000Z" ||
		slots[0].Available || !slots[1].Available || slots[2].Available || !slots[3].Available {
		t.Fatalf("booking availability did not follow the TypeScript UTC rules: %+v, %v", slots, err)
	}
}
