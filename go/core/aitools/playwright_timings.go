package aitools

import (
	"math"
	"time"
)

const maxPlaywrightTimingSteps = 2000

type PlaywrightTimingLocation struct {
	File   string `json:"file"`
	Line   int    `json:"line"`
	Column int    `json:"column"`
}

// PlaywrightTimingStep contains only the native clocks and source location.
// Title is used to locate the teardown boundary and stays out of the report.
type PlaywrightTimingStep struct {
	Title      string `json:"-"`
	Category   string
	StartTime  time.Time
	DurationMS float64
	Location   *PlaywrightTimingLocation
	Failed     bool
	Steps      []PlaywrightTimingStep
}

type PlaywrightAttempt struct {
	StartTime  time.Time
	DurationMS float64
	Steps      []PlaywrightTimingStep
}

type PlaywrightTimelineStep struct {
	Parent     *int                      `json:"parent"`
	Category   string                    `json:"category"`
	StartTime  *string                   `json:"startTime"`
	DurationMS *float64                  `json:"durationMs"`
	Unfinished bool                      `json:"unfinished,omitempty"`
	Location   *PlaywrightTimingLocation `json:"location,omitempty"`
	Failed     bool                      `json:"failed"`
}

type PlaywrightTimings struct {
	Version      int                      `json:"version"`
	StartTime    *string                  `json:"startTime"`
	DurationMS   *float64                 `json:"durationMs"`
	Steps        []PlaywrightTimelineStep `json:"steps"`
	OmittedSteps int                      `json:"omittedSteps"`
}

// PlaywrightAttemptTimings captures up to 2,000 native steps from a failed
// attempt for diagnostics. It uses existing reporter data and excludes titles
// and failure details.
func PlaywrightAttemptTimings(attempt PlaywrightAttempt) PlaywrightTimings {
	cutoff := playwrightMillis(attempt.StartTime) + attempt.DurationMS
	for _, step := range attempt.Steps {
		if step.Category == "hook" && step.Title == "After Hooks" {
			cutoff = playwrightMillis(step.StartTime)
			break
		}
	}
	out := PlaywrightTimings{
		Version: 1, StartTime: playwrightISO(attempt.StartTime), DurationMS: playwrightDuration(attempt.DurationMS),
		Steps: make([]PlaywrightTimelineStep, 0, min(len(attempt.Steps), maxPlaywrightTimingSteps)),
	}
	type frame struct {
		siblings []PlaywrightTimingStep
		owner    *PlaywrightTimingStep
		parent   int
	}
	stack := []frame{{siblings: attempt.Steps, parent: -1}}
	ancestors := make(map[*PlaywrightTimingStep]struct{})
	for len(stack) != 0 {
		top := &stack[len(stack)-1]
		if len(top.siblings) == 0 {
			delete(ancestors, top.owner)
			stack = stack[:len(stack)-1]
			continue
		}
		step := &top.siblings[0]
		top.siblings = top.siblings[1:]
		if _, cyclic := ancestors[step]; cyclic {
			out.OmittedSteps++
			continue
		}
		index := -1
		if len(out.Steps) < maxPlaywrightTimingSteps {
			index = len(out.Steps)
			out.Steps = append(out.Steps, summarizePlaywrightStep(step, top.parent, cutoff))
		} else {
			out.OmittedSteps++
		}
		if len(step.Steps) != 0 {
			ancestors[step] = struct{}{}
			stack = append(stack, frame{siblings: step.Steps, owner: step, parent: index})
		}
	}
	return out
}

func summarizePlaywrightStep(step *PlaywrightTimingStep, parent int, cutoff float64) PlaywrightTimelineStep {
	entry := PlaywrightTimelineStep{Category: step.Category, StartTime: playwrightISO(step.StartTime), Failed: step.Failed}
	if parent >= 0 {
		entry.Parent = &parent
	}
	if step.Location != nil {
		location := *step.Location
		entry.Location = &location
	}
	duration := step.DurationMS
	if duration < 0 {
		entry.Unfinished = true
		duration = cutoff - playwrightMillis(step.StartTime)
		if duration < 0 {
			duration = math.NaN()
		}
	}
	entry.DurationMS = playwrightDuration(duration)
	return entry
}

func playwrightISO(clock time.Time) *string {
	if clock.IsZero() {
		return nil
	}
	value := clock.UTC().Format("2006-01-02T15:04:05.000Z")
	return &value
}

func playwrightMillis(clock time.Time) float64 {
	if clock.IsZero() {
		return math.NaN()
	}
	return float64(clock.UnixMilli())
}

func playwrightDuration(duration float64) *float64 {
	if math.IsNaN(duration) || math.IsInf(duration, 0) {
		return nil
	}
	return &duration
}
