package fitbit

import (
	"encoding/json"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/wearable"
)

const isoMilliseconds = "2006-01-02T15:04:05.000Z"

type activity struct {
	Steps            float64
	CaloriesOut      float64
	FairlyActive     float64 `json:"fairlyActiveMinutes"`
	VeryActive       float64 `json:"veryActiveMinutes"`
	LightlyActive    float64 `json:"lightlyActiveMinutes"`
	Floors           *float64
	Elevation        *float64
	RestingHeartRate *float64
	Distances        []struct {
		Activity string
		Distance float64
	}
}

func (a activity) normalize(day wearable.Date) wearable.DailyActivity {
	distance := 0.0
	for _, entry := range a.Distances {
		if entry.Activity == "total" {
			distance = entry.Distance
			break
		}
		distance += entry.Distance
	}
	return wearable.DailyActivity{Date: day, Steps: a.Steps, DistanceMeters: distance * 1000,
		CaloriesOut: a.CaloriesOut, ActiveMinutes: a.FairlyActive + a.VeryActive + a.LightlyActive,
		Floors: a.Floors, ElevationMeters: a.Elevation, RestingHeartRate: a.RestingHeartRate}
}

type sleep struct {
	ID            json.Number   `json:"logId"`
	Day           wearable.Date `json:"dateOfSleep"`
	StartTime     string
	EndTime       string
	Duration      float64
	Efficiency    *float64
	IsMainSleep   bool
	MinutesAsleep *float64
	TimeInBed     *float64
	Levels        struct {
		Summary map[string]struct{ Minutes *float64 }
		Data    []struct {
			DateTime string
			Level    string
			Seconds  float64
		}
	}
}

func SleepStage(level string) wearable.SleepStage {
	switch level {
	case "wake", "awake":
		return wearable.Awake
	case "light", "deep", "rem", "restless", "asleep":
		return wearable.SleepStage(level)
	default:
		return wearable.Unknown
	}
}

func normalizeSleep(day wearable.Date, entries []sleep) []wearable.SleepSession {
	result := make([]wearable.SleepSession, 0, len(entries))
	for _, entry := range entries {
		if entry.Day == "" {
			entry.Day = day
		}
		session := wearable.SleepSession{ID: entry.ID.String(), Date: entry.Day, Start: entry.StartTime, End: entry.EndTime,
			TimeInBedMinutes: math.Floor(entry.Duration/60000 + 0.5), Efficiency: entry.Efficiency, IsMainSleep: entry.IsMainSleep}
		if entry.TimeInBed != nil {
			session.TimeInBedMinutes = *entry.TimeInBed
		}
		efficiency := 100.0
		if entry.Efficiency != nil {
			efficiency = *entry.Efficiency
		}
		session.TimeAsleepMinutes = math.Floor((entry.Duration/60000)*(efficiency/100) + 0.5)
		if entry.MinutesAsleep != nil {
			session.TimeAsleepMinutes = *entry.MinutesAsleep
		}
		summary := entry.Levels.Summary
		awake, ok := summary["wake"]
		if !ok {
			awake = summary["awake"]
		}
		if awake.Minutes != nil || summary["light"].Minutes != nil || summary["deep"].Minutes != nil || summary["rem"].Minutes != nil || summary["restless"].Minutes != nil {
			session.StageSummary = &wearable.SleepStageSummary{AwakeMinutes: awake.Minutes, LightMinutes: summary["light"].Minutes,
				DeepMinutes: summary["deep"].Minutes, REMMinutes: summary["rem"].Minutes, RestlessMinutes: summary["restless"].Minutes}
		}
		for _, segment := range entry.Levels.Data {
			start := parseTimestamp(segment.DateTime)
			if start.IsZero() || segment.Seconds < 0 || segment.Seconds > 86400 {
				continue
			}
			end := start.Add(time.Duration(segment.Seconds * float64(time.Second)))
			session.Segments = append(session.Segments, wearable.SleepStageSegment{Stage: SleepStage(segment.Level),
				Start: start.UTC().Format(isoMilliseconds), End: end.UTC().Format(isoMilliseconds), DurationSeconds: segment.Seconds})
		}
		result = append(result, session)
	}
	slices.SortStableFunc(result, func(a, b wearable.SleepSession) int { return parseTimestamp(a.Start).Compare(parseTimestamp(b.Start)) })
	return result
}

func parseTimestamp(raw string) time.Time {
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05"} {
		if parsed, err := time.Parse(layout, raw); err == nil {
			return parsed
		}
	}
	return time.Time{}
}

type heartRate struct {
	DateTime wearable.Date
	Value    struct {
		RestingHeartRate *float64
		HeartRateZones   []struct {
			Name        *string
			Min         *float64
			Max         *float64
			Minutes     float64
			CaloriesOut *float64
		}
	}
}

func (h heartRate) normalize(day wearable.Date) wearable.HeartRateSummary {
	if h.DateTime != "" {
		day = h.DateTime
	}
	result := wearable.HeartRateSummary{Date: day, RestingHeartRate: h.Value.RestingHeartRate}
	for _, zone := range h.Value.HeartRateZones {
		if zone.Min == nil || zone.Max == nil {
			continue
		}
		name := "unknown"
		if zone.Name != nil {
			name = *zone.Name
		}
		result.Zones = append(result.Zones, wearable.HeartRateZone{Name: name, MinBPM: *zone.Min, MaxBPM: *zone.Max,
			Minutes: zone.Minutes, CaloriesOut: zone.CaloriesOut})
	}
	return result
}

type weight struct {
	ID     json.Number `json:"logId"`
	Date   wearable.Date
	Time   string
	Weight float64
	BMI    *float64
	Fat    *float64
}

func normalizeWeights(entries []weight, start, end time.Time) []wearable.WeightEntry {
	result := make([]wearable.WeightEntry, 0, len(entries))
	for _, entry := range entries {
		day, err := entry.Date.Parse()
		if err != nil || day.Before(start) || day.After(end) {
			continue
		}
		if entry.Time == "" {
			entry.Time = "00:00:00"
		}
		timestamp := string(entry.Date) + "T" + entry.Time + "Z"
		if _, err := time.Parse(time.RFC3339Nano, timestamp); err != nil {
			continue
		}
		result = append(result, wearable.WeightEntry{ID: entry.ID.String(), RecordedAt: timestamp, Date: entry.Date,
			WeightKG: entry.Weight, BMI: entry.BMI, BodyFatPercent: entry.Fat})
	}
	slices.SortStableFunc(result, func(a, b wearable.WeightEntry) int { return strings.Compare(a.RecordedAt, b.RecordedAt) })
	return result
}
