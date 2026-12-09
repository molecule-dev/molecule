package aitools

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"
)

func TestPlaywrightTimingsPreserveNativeClockAndTeardown(t *testing.T) {
	start := time.Date(2026, time.December, 7, 10, 30, 0, 0, time.UTC)
	location := &PlaywrightTimingLocation{File: "go-app.spec.ts", Line: 29, Column: 8}
	timings := PlaywrightAttemptTimings(PlaywrightAttempt{
		StartTime: start, DurationMS: 300,
		Steps: []PlaywrightTimingStep{
			{Title: "go-private-action-title", Category: "test.step", StartTime: start, DurationMS: 240, Location: location,
				Steps: []PlaywrightTimingStep{
					{Title: "go-private-form-value", Category: "pw:api", StartTime: start.Add(50 * time.Millisecond), DurationMS: -1, Failed: true},
					{Category: "expect", StartTime: start.Add(400 * time.Millisecond), DurationMS: -1},
					{Category: "pw:api", DurationMS: -1},
				}},
			{Title: "After Hooks", Category: "hook", StartTime: start.Add(200 * time.Millisecond), DurationMS: 100},
		},
	})
	location.Line = 100
	if timings.Version != 1 || timings.StartTime == nil || *timings.StartTime != "2026-12-07T10:30:00.000Z" ||
		timings.DurationMS == nil || *timings.DurationMS != 300 || len(timings.Steps) != 5 || timings.OmittedSteps != 0 {
		t.Fatal("attempt-level native timings changed")
	}
	parent, action, late, unknown, teardown := timings.Steps[0], timings.Steps[1], timings.Steps[2], timings.Steps[3], timings.Steps[4]
	if parent.Parent != nil || parent.Location == nil || parent.Location.Line != 29 ||
		!action.Unfinished || !action.Failed || action.Parent == nil || *action.Parent != 0 ||
		action.DurationMS == nil || *action.DurationMS != 150 || teardown.Parent != nil {
		t.Fatal("tree order, source location or teardown cutoff changed")
	}
	if !late.Unfinished || late.DurationMS != nil || !unknown.Unfinished || unknown.StartTime != nil || unknown.DurationMS != nil {
		t.Fatal("inconsistent native clocks did not stay unknown")
	}
	payload, err := json.Marshal(timings)
	if err != nil || strings.Contains(string(payload), "go-private") || strings.Contains(string(payload), "After Hooks") {
		t.Fatal("timing report retained private titles")
	}
}

func TestPlaywrightTimingsBoundTheTreeAndPreserveUnknownValues(t *testing.T) {
	children := make([]PlaywrightTimingStep, maxPlaywrightTimingSteps+2)
	for index := range children {
		children[index].DurationMS = math.Inf(1)
	}
	steps := []PlaywrightTimingStep{{Category: "pw:api", Steps: children}}
	timings := PlaywrightAttemptTimings(PlaywrightAttempt{DurationMS: math.NaN(), Steps: steps})
	if timings.DurationMS != nil || len(timings.Steps) != maxPlaywrightTimingSteps || timings.OmittedSteps != 3 {
		t.Fatal("large or malformed reporter input could not be summarized")
	}
	last := timings.Steps[maxPlaywrightTimingSteps-1]
	if last.Parent == nil || *last.Parent != 0 || last.DurationMS != nil {
		t.Fatal("the step cap discarded the wrong parent or fabricated a duration")
	}
	cycle := []PlaywrightTimingStep{{Category: "go-step"}}
	cycle[0].Steps = cycle
	if report := PlaywrightAttemptTimings(PlaywrightAttempt{Steps: cycle}); len(report.Steps) != 1 || report.OmittedSteps != 1 {
		t.Fatal("malformed recursive input escaped the traversal bound")
	}
	start := time.Date(2026, time.December, 7, 10, 30, 0, 0, time.UTC)
	report := PlaywrightAttemptTimings(PlaywrightAttempt{StartTime: start, DurationMS: 70, Steps: []PlaywrightTimingStep{
		{Category: "pw:api", StartTime: start.Add(20 * time.Millisecond), DurationMS: -1},
	}})
	if duration := report.Steps[0].DurationMS; duration == nil || *duration != 50 {
		t.Fatal("unfinished action did not fall back to the attempt end")
	}
}
