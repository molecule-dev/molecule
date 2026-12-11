package calendarwire

import (
	"slices"
	"strings"
	"time"
	_ "time/tzdata" // Keep IANA time zones available in minimal deployments.

	"github.com/molecule-dev/molecule/go/core/calendar"
)

func ParseTime(value, zone string) (time.Time, bool) {
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.999999999-0700"} {
		if date, err := time.Parse(layout, value); err == nil {
			return date, true
		}
	}
	if zone == "" {
		zone = "UTC"
	}
	location, err := time.LoadLocation(zone)
	if err != nil {
		return time.Time{}, false
	}
	for _, layout := range []string{"2006-01-02T15:04:05.999999999", "2006-01-02T15:04", time.DateOnly} {
		if date, err := time.ParseInLocation(layout, value, location); err == nil {
			return date, true
		}
	}
	return time.Time{}, false
}

func ValidWindow(start, end, zone string) bool {
	low, ok := ParseTime(start, zone)
	high, valid := ParseTime(end, zone)
	return ok && valid && low.Before(high)
}

func ValidList(options calendar.ListOptions) bool {
	return ValidWindow(options.TimeMin, options.TimeMax, "") && (options.MaxResults == nil || *options.MaxResults > 0) &&
		(options.OrderBy == "" || options.OrderBy == calendar.StartTime || options.OrderBy == calendar.Updated)
}

func ValidFreeBusy(ids []string, options calendar.FreeBusyOptions) bool {
	if len(ids) == 0 || !ValidWindow(options.TimeMin, options.TimeMax, options.TimeZone) ||
		options.DurationMinutes <= 0 || options.DurationMinutes > int64DurationMinutes {
		return false
	}
	for _, id := range ids {
		if strings.TrimSpace(id) == "" || len(id) > 4096 || strings.ContainsAny(id, "\x00\r\n") {
			return false
		}
	}
	return true
}

const int64DurationMinutes = int((1<<63 - 1) / time.Minute)

func ToUpdate(event calendar.Event) calendar.Update {
	result := calendar.Update{Summary: &event.Summary, Start: &event.Start, End: &event.End, Description: event.Description,
		Location: event.Location, AllDay: event.AllDay}
	if event.TimeZone != "" {
		result.TimeZone = &event.TimeZone
	}
	if event.Attendees != nil {
		result.Attendees = &event.Attendees
	}
	if event.Status != "" {
		result.Status = &event.Status
	}
	return result
}

func ValidUpdate(update calendar.Update) bool {
	zone := ""
	if update.TimeZone != nil {
		zone = *update.TimeZone
	}
	if update.Start != nil && update.End != nil && !ValidWindow(*update.Start, *update.End, zone) {
		return false
	}
	for _, value := range []*string{update.Start, update.End} {
		if value == nil {
			continue
		}
		if update.AllDay != nil && *update.AllDay {
			if _, err := time.Parse(time.DateOnly, *value); err != nil {
				return false
			}
		} else if _, ok := ParseTime(*value, zone); !ok {
			return false
		}
	}
	return true
}

func ComputeFreeSlots(slots []calendar.Slot, windowStart, windowEnd string, durationMinutes int) []calendar.Slot {
	busy := make([]calendar.BusyBlock, len(slots))
	for index, slot := range slots {
		busy[index].Slot = slot
	}
	return FreeSlots(busy, calendar.FreeBusyOptions{TimeMin: windowStart, TimeMax: windowEnd, DurationMinutes: durationMinutes})
}

func FreeSlots(busy []calendar.BusyBlock, options calendar.FreeBusyOptions) []calendar.Slot {
	result := []calendar.Slot{}
	start, ok := ParseTime(options.TimeMin, options.TimeZone)
	end, valid := ParseTime(options.TimeMax, options.TimeZone)
	if !ok || !valid || !start.Before(end) || options.DurationMinutes <= 0 || options.DurationMinutes > int64DurationMinutes {
		return result
	}
	minimum := time.Duration(options.DurationMinutes) * time.Minute
	type interval struct{ start, end time.Time }
	blocks := make([]interval, 0, len(busy))
	for _, block := range busy {
		from, validFrom := ParseTime(block.Start, options.TimeZone)
		to, validTo := ParseTime(block.End, options.TimeZone)
		if !validFrom || !validTo || !from.Before(to) || !start.Before(to) || !from.Before(end) {
			continue
		}
		if from.Before(start) {
			from = start
		}
		if to.After(end) {
			to = end
		}
		blocks = append(blocks, interval{from, to})
	}
	slices.SortFunc(blocks, func(a, b interval) int { return a.start.Compare(b.start) })
	cursor := start
	for _, block := range blocks {
		if block.start.Sub(cursor) >= minimum {
			result = append(result, calendar.Slot{Start: wireTime(cursor), End: wireTime(block.start)})
		}
		if block.end.After(cursor) {
			cursor = block.end
		}
	}
	if end.Sub(cursor) >= minimum {
		result = append(result, calendar.Slot{Start: wireTime(cursor), End: wireTime(end)})
	}
	return result
}

func wireTime(value time.Time) string { return value.UTC().Format("2006-01-02T15:04:05.000Z") }
