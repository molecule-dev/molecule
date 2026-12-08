package mockserver

import (
	"math"
	"strings"
	"time"
	"unicode/utf16"
)

// FixtureNow is the stable time anchor for generated screenshot fixtures.
func FixtureNow() time.Time { return time.Date(2026, time.April, 1, 12, 0, 0, 0, time.UTC) }

// SeededRandom produces the same Mulberry32 sequence as the TypeScript fixture generator.
func SeededRandom(seed uint32) func() float64 {
	return func() float64 {
		seed += 0x6d2b79f5
		value := (seed ^ (seed >> 15)) * (1 | seed)
		value ^= value + (value^(value>>7))*(61|value)
		return float64(value^(value>>14)) / 4294967296
	}
}

// SeedFromPath derives a stable seed from the application and endpoint names.
func SeedFromPath(appType, path string) uint32 {
	var result uint32
	for _, code := range utf16.Encode([]rune(appType + ":" + path)) {
		result = result*31 + uint32(code)
	}
	return result
}

// SeededPick chooses one element or returns false for an empty input.
func SeededPick[T any](random func() float64, values []T) (T, bool) {
	if len(values) == 0 {
		var zero T
		return zero, false
	}
	return values[SeededInt(random, 0, len(values)-1)], true
}

func SeededInt(random func() float64, minimum, maximum int) int {
	return int(math.Floor(random()*float64(maximum-minimum+1))) + minimum
}

func SeededDollars(random func() float64, minimum, maximum float64) float64 {
	return math.Floor((random()*(maximum-minimum)+minimum)*100+0.5) / 100
}

func SeededRecentDate(random func() float64, days int) time.Time {
	return FixtureNow().AddDate(0, 0, -int(math.Floor(random()*float64(days))))
}

func SeededFutureDate(random func() float64, days int) time.Time {
	return FixtureNow().AddDate(0, 0, int(math.Floor(random()*float64(days))))
}

// SeededUUID creates a UUID-shaped fixture identifier for deterministic snapshots.
func SeededUUID(random func() float64) string {
	const digits = "0123456789abcdef"
	var value strings.Builder
	value.Grow(36)
	for i := range 36 {
		switch i {
		case 8, 13, 18, 23:
			value.WriteByte('-')
		case 14:
			value.WriteByte('4')
		default:
			value.WriteByte(digits[SeededInt(random, 0, 15)])
		}
	}
	return value.String()
}
