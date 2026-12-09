package reportdb

import (
	"errors"
	"strconv"
	"strings"
	"time"
)

// CronMatches matches a five-field numeric cron expression in UTC. When both
// day fields are restricted, either may match. Sunday is 0 or 7.
func CronMatches(expression string, instant time.Time) (bool, error) {
	fields := strings.Fields(expression)
	if len(fields) != 5 || len(expression) > 256 {
		return false, errors.New("reporting: expected five numeric cron fields")
	}
	instant = instant.UTC()
	values := [...]int{instant.Minute(), instant.Hour(), instant.Day(), int(instant.Month()), int(instant.Weekday())}
	bounds := [...][2]int{{0, 59}, {0, 23}, {1, 31}, {1, 12}, {0, 7}}
	var matches [5]bool
	for i, field := range fields {
		bits, err := cronField(field, bounds[i][0], bounds[i][1])
		if err != nil {
			return false, err
		}
		matches[i] = bits&(uint64(1)<<values[i]) != 0
		if i == 4 && values[i] == 0 {
			matches[i] = matches[i] || bits&(1<<7) != 0
		}
	}
	day := matches[2] && matches[4]
	if fields[2] != "*" && fields[4] != "*" {
		day = matches[2] || matches[4]
	}
	return matches[0] && matches[1] && day && matches[3], nil
}

// ParseCronField returns the numeric values selected by one cron field.
// The bounds must be within the numeric range of the five UTC cron fields.
func ParseCronField(field string, minValue, maxValue int) (map[int]struct{}, error) {
	if minValue < 0 || maxValue > 59 || minValue > maxValue || len(field) > 256 {
		return nil, errors.New("reporting: invalid cron field bounds")
	}
	bits, err := cronField(field, minValue, maxValue)
	if err != nil {
		return nil, err
	}
	values := make(map[int]struct{})
	for value := minValue; value <= maxValue; value++ {
		if bits&(uint64(1)<<value) != 0 {
			values[value] = struct{}{}
		}
	}
	return values, nil
}

func cronField(field string, minValue, maxValue int) (uint64, error) {
	var set uint64
	for part := range strings.SplitSeq(field, ",") {
		span, stepValue, stepped := strings.Cut(part, "/")
		step := 1
		if stepped {
			var err error
			step, err = strconv.Atoi(stepValue)
			if err != nil || step < 1 {
				return 0, errors.New("reporting: invalid cron step")
			}
		}
		start, end := minValue, maxValue
		if span != "*" {
			from, to, bounded := strings.Cut(span, "-")
			var err error
			start, err = strconv.Atoi(from)
			if err != nil || start < minValue || start > maxValue {
				return 0, errors.New("reporting: invalid cron value")
			}
			if bounded {
				end, err = strconv.Atoi(to)
				if err != nil || end < start || end > maxValue {
					return 0, errors.New("reporting: invalid cron range")
				}
			} else if !stepped {
				end = start
			}
		}
		for value := start; ; value += step {
			set |= uint64(1) << value
			if step > end-value {
				break
			}
		}
	}
	return set, nil
}
