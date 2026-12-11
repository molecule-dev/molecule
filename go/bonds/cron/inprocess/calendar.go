package inprocess

import (
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"

	robcron "github.com/robfig/cron/v3"
)

var calendarAliases = map[string]string{
	"@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *", "@monthly": "0 0 1 * *", "@weekly": "0 0 * * 0",
	"@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@hourly": "0 * * * *",
}

var (
	monthNames = strings.NewReplacer(
		"january", "1", "february", "2", "march", "3", "april", "4", "may", "5", "june", "6",
		"july", "7", "august", "8", "september", "9", "october", "10", "november", "11", "december", "12",
		"jan", "1", "feb", "2", "mar", "3", "apr", "4", "jun", "6", "jul", "7", "aug", "8", "sep", "9", "oct", "10", "nov", "11", "dec", "12",
	)
	weekdayNames = strings.NewReplacer(
		"sunday", "0", "monday", "1", "tuesday", "2", "wednesday", "3", "thursday", "4", "friday", "5", "saturday", "6",
		"sun", "0", "mon", "1", "tue", "2", "wed", "3", "thu", "4", "fri", "5", "sat", "6",
	)
	numericRange = regexp.MustCompile(`^(\d+)-(\d+)(?:/(\d+))?$`)
	monthDayRule = regexp.MustCompile(`^(?:L(?:-(\d{1,2}))?|(\d{1,2}|L)W)$`)
	weekdayRule  = regexp.MustCompile(`^([0-7])(?:L|#([1-5]))$`)
)

func parseCalendar(expression, zone string) (robcron.Schedule, error) {
	if _, err := time.LoadLocation(zone); err != nil {
		return nil, errors.New("cron: invalid timezone")
	}
	if alias := calendarAliases[strings.ToLower(strings.TrimSpace(expression))]; alias != "" {
		expression = alias
	}
	fields := strings.Fields(strings.ToLower(expression))
	if len(fields) == 5 {
		fields = append([]string{"0"}, fields...)
	}
	if len(fields) != 6 {
		return nil, errors.New("cron: expected five or six calendar fields")
	}
	fields[4] = monthNames.Replace(fields[4])
	fields[5] = weekdayNames.Replace(fields[5])
	dates, days := extractPredicates(fields[3], monthDay)
	weekdays, weeks := extractPredicates(fields[5], weekDay)
	fields[3], fields[5] = dates, weekdays
	for field, limits := range [][2]int{{0, 59}, {0, 59}, {0, 23}, {1, 31}, {1, 12}, {0, 6}} {
		fields[field] = expandRanges(fields[field], limits[0], limits[1], field == 5)
	}
	noDates, noWeekdays := dates == "", weekdays == ""
	if noDates {
		fields[3] = "*"
	}
	if noWeekdays {
		fields[5] = "*"
	}
	calendar, err := parser.Parse("CRON_TZ=" + zone + " " + strings.Join(fields, " "))
	if err != nil {
		return nil, errors.New("cron: invalid calendar expression")
	}
	const star = uint64(1) << 63
	spec := calendar.(*robcron.SpecSchedule)
	compiled := matchingCalendar{schedule: spec, days: days, weeks: weeks}
	if !noDates {
		compiled.dateMask = spec.Dom
	}
	if !noWeekdays {
		compiled.weekMask = spec.Dow
	}
	spec.Dom, spec.Dow = star|0xfffffffe, star|0x7f
	return compiled, nil
}

func extractPredicates(input string, compile func(string) dayPredicate) (string, []dayPredicate) {
	var plain []string
	var predicates []dayPredicate
	for token := range strings.SplitSeq(input, ",") {
		if predicate := compile(strings.ToUpper(token)); predicate != nil {
			predicates = append(predicates, predicate)
		} else {
			plain = append(plain, token)
		}
	}
	return strings.Join(plain, ","), predicates
}

func expandRanges(field string, low, high int, weekday bool) string {
	safetyMax := high
	if weekday {
		safetyMax = 7
	}
	var terms []string
	for token := range strings.SplitSeq(field, ",") {
		if weekday && token == "7" {
			terms = append(terms, "0")
			continue
		}
		match := numericRange.FindStringSubmatch(token)
		if match == nil {
			terms = append(terms, token)
			continue
		}
		first, firstError := strconv.Atoi(match[1])
		last, lastError := strconv.Atoi(match[2])
		step := 1
		var stepError error
		if match[3] != "" {
			step, stepError = strconv.Atoi(match[3])
		}
		if firstError != nil || lastError != nil || stepError != nil || step <= 0 ||
			first < low || first > safetyMax || last < low || last > safetyMax {
			terms = append(terms, token)
			continue
		}
		if first <= last && last <= high {
			terms = append(terms, token)
			continue
		}
		size := high - low + 1
		span := last - first
		if span < 0 {
			span = (span%size + size) % size
		}
		for offset := 0; offset <= span; offset += step {
			value := low + (first+offset-low)%size
			terms = append(terms, strconv.Itoa(value))
		}
	}
	return strings.Join(terms, ",")
}

type dayPredicate func(time.Time) bool

func monthDay(token string) dayPredicate {
	match := monthDayRule.FindStringSubmatch(token)
	if match == nil {
		return nil
	}
	if match[2] == "" {
		offset, _ := strconv.Atoi(match[1])
		if offset > 30 {
			return nil
		}
		return func(day time.Time) bool { return day.Day() == lastDayOfMonth(day)-offset }
	}
	target, _ := strconv.Atoi(match[2])
	last := match[2] == "L"
	if !last && (target < 1 || target > 31) {
		return nil
	}
	return func(day time.Time) bool {
		monthEnd := lastDayOfMonth(day)
		nearest := target
		if last {
			nearest = monthEnd
		}
		if nearest > monthEnd {
			return false
		}
		proposed := time.Date(day.Year(), day.Month(), nearest, 12, 0, 0, 0, day.Location())
		switch proposed.Weekday() {
		case time.Saturday:
			if nearest == 1 {
				nearest += 2
			} else {
				nearest--
			}
		case time.Sunday:
			if nearest == monthEnd {
				nearest -= 2
			} else {
				nearest++
			}
		}
		return day.Day() == nearest
	}
}

func weekDay(token string) dayPredicate {
	match := weekdayRule.FindStringSubmatch(token)
	if match == nil {
		return nil
	}
	weekday, _ := strconv.Atoi(match[1])
	if match[2] == "" {
		return func(day time.Time) bool { return int(day.Weekday()) == weekday%7 && day.Day()+7 > lastDayOfMonth(day) }
	}
	nth, _ := strconv.Atoi(match[2])
	return func(day time.Time) bool { return int(day.Weekday()) == weekday%7 && 1+(day.Day()-1)/7 == nth }
}

func lastDayOfMonth(day time.Time) int {
	return time.Date(day.Year(), day.Month()+1, 0, 12, 0, 0, 0, day.Location()).Day()
}

type matchingCalendar struct {
	schedule           *robcron.SpecSchedule
	dateMask, weekMask uint64
	days, weeks        []dayPredicate
}

func (s matchingCalendar) Next(from time.Time) time.Time {
	from = from.In(s.schedule.Location)
	next := s.schedule.Next(from)
	limit := from.AddDate(100, 0, 0)
	for !next.IsZero() && next.Before(limit) {
		if end := repeatedWallTimeEnd(next); !end.IsZero() {
			next = s.schedule.Next(end.Add(-time.Nanosecond))
			continue
		}
		if matches(s.dateMask, next.Day(), s.days, next) && matches(s.weekMask, int(next.Weekday()), s.weeks, next) {
			return next
		}
		year, month, day := next.Date()
		midnight := time.Date(year, month, day+1, 0, 0, 0, 0, next.Location())
		for !midnight.After(next) {
			midnight = midnight.Add(time.Hour)
		}
		next = s.schedule.Next(midnight.Add(-time.Nanosecond))
	}
	return time.Time{}
}

// A fall-back transition repeats local wall times. Node schedules each of those times once.
func repeatedWallTimeEnd(candidate time.Time) time.Time {
	start, _ := candidate.ZoneBounds()
	if start.IsZero() {
		return time.Time{}
	}
	_, original := start.Add(-time.Nanosecond).Zone()
	_, current := candidate.Zone()
	if original > current {
		end := start.Add(time.Duration(original-current) * time.Second)
		if candidate.Before(end) {
			return end
		}
	}
	return time.Time{}
}

func matches(mask uint64, number int, predicates []dayPredicate, day time.Time) bool {
	if mask&(uint64(1)<<number) != 0 {
		return true
	}
	for _, predicate := range predicates {
		if predicate(day) {
			return true
		}
	}
	return false
}
