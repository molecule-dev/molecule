// Package oura links Oura Ring accounts and normalizes their daily data.
package oura

import (
	"context"
	"math"
	"net/url"
	"slices"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/wearable/internal/wearablewire"
	"github.com/molecule-dev/molecule/go/core/wearable"
)

const Name = "oura"

type Config = wearablewire.Config
type Authorization = wearablewire.Authorization

type Provider struct{ session *wearablewire.Client }

var _ wearable.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	client, err := wearablewire.New(config, wearablewire.Defaults{
		Name: Name, Environment: "OAUTH_OURA", RequireClientSecret: true, RevocationTokenParameter: "access_token",
		APIBaseURL: "https://api.ouraring.com/v2", AuthorizationURL: "https://cloud.ouraring.com/oauth/authorize",
		TokenURL: "https://api.ouraring.com/oauth/token", RevocationURL: "https://api.ouraring.com/oauth/revoke",
		Scopes: []string{"daily", "heartrate", "personal", "session"},
	})
	if err != nil {
		return nil, err
	}
	return &Provider{session: client}, nil
}

func (*Provider) Name() string { return Name }

// StartAuthorize returns state for a host to store and verify on its OAuth callback.
func (p *Provider) StartAuthorize() (Authorization, error) {
	start, _, err := p.session.StartAuthorize(false)
	return start, err
}

func (p *Provider) Connect(ctx context.Context, userID, code string) (wearable.Connection, error) {
	return p.session.Connect(ctx, userID, code, "")
}

func (p *Provider) RefreshConnection(ctx context.Context, userID string) (wearable.Connection, error) {
	return p.session.RefreshConnection(ctx, userID)
}

func (p *Provider) Disconnect(ctx context.Context, userID string) error {
	return p.session.Disconnect(ctx, userID)
}

type collection[T any] struct {
	Data []T `json:"data"`
}

func dayRange(date wearable.Date) (url.Values, error) {
	if _, err := date.Parse(); err != nil {
		return nil, err
	}
	return url.Values{"start_date": {string(date)}, "end_date": {string(date)}}, nil
}

type activity struct {
	Day      wearable.Date `json:"day"`
	Steps    float64       `json:"steps"`
	Meters   float64       `json:"equivalent_walking_distance"`
	Calories float64       `json:"total_calories"`
	High     float64       `json:"high_activity_time"`
	Medium   float64       `json:"medium_activity_time"`
	Low      float64       `json:"low_activity_time"`
}

func (p *Provider) GetDailyActivity(ctx context.Context, userID string, date wearable.Date) (wearable.DailyActivity, error) {
	query, err := dayRange(date)
	if err != nil {
		return wearable.DailyActivity{}, err
	}
	resp, err := wearablewire.Get[collection[activity]](ctx, p.session, userID, "/usercollection/daily_activity", query)
	if err != nil {
		return wearable.DailyActivity{}, err
	}
	var chosen activity
	for i, entry := range resp.Data {
		if i == 0 || entry.Day == date {
			chosen = entry
		}
		if entry.Day == date {
			break
		}
	}
	if chosen.Day == "" {
		chosen.Day = date
	}
	return wearable.DailyActivity{Date: chosen.Day, Steps: chosen.Steps, DistanceMeters: chosen.Meters,
		CaloriesOut: chosen.Calories, ActiveMinutes: minutes(chosen.High + chosen.Medium + chosen.Low)}, nil
}

type sleep struct {
	ID         string        `json:"id"`
	Day        wearable.Date `json:"day"`
	Start      string        `json:"bedtime_start"`
	End        string        `json:"bedtime_end"`
	Type       string        `json:"type"`
	Total      float64       `json:"total_sleep_duration"`
	InBed      *float64      `json:"time_in_bed"`
	Awake      *float64      `json:"awake_time"`
	Light      *float64      `json:"light_sleep_duration"`
	Deep       *float64      `json:"deep_sleep_duration"`
	REM        *float64      `json:"rem_sleep_duration"`
	Efficiency *float64      `json:"efficiency"`
	Hypnogram  string        `json:"sleep_phase_5_min"`
}

func (p *Provider) GetDailySleep(ctx context.Context, userID string, date wearable.Date) ([]wearable.SleepSession, error) {
	query, err := dayRange(date)
	if err != nil {
		return nil, err
	}
	resp, err := wearablewire.Get[collection[sleep]](ctx, p.session, userID, "/usercollection/sleep", query)
	if err != nil {
		return nil, err
	}
	result := make([]wearable.SleepSession, 0, len(resp.Data))
	for _, entry := range resp.Data {
		if entry.Day == "" {
			entry.Day = date
		}
		inBed := entry.Total
		if entry.InBed != nil {
			inBed = *entry.InBed
		}
		var summary *wearable.SleepStageSummary
		if entry.Awake != nil || entry.Light != nil || entry.Deep != nil || entry.REM != nil {
			summary = &wearable.SleepStageSummary{AwakeMinutes: optionalMinutes(entry.Awake), LightMinutes: optionalMinutes(entry.Light),
				DeepMinutes: optionalMinutes(entry.Deep), REMMinutes: optionalMinutes(entry.REM)}
		}
		result = append(result, wearable.SleepSession{ID: entry.ID, Date: entry.Day, Start: entry.Start, End: entry.End,
			TimeInBedMinutes: minutes(inBed), TimeAsleepMinutes: minutes(entry.Total), Efficiency: entry.Efficiency,
			IsMainSleep: entry.Type == "long_sleep", StageSummary: summary, Segments: DecodeHypnogram(entry.Hypnogram, entry.Start)})
	}
	slices.SortStableFunc(result, func(left, right wearable.SleepSession) int {
		a, _ := time.Parse(time.RFC3339Nano, left.Start)
		b, _ := time.Parse(time.RFC3339Nano, right.Start)
		return a.Compare(b)
	})
	return result, nil
}

func minutes(seconds float64) float64 { return math.Floor(seconds/60 + 0.5) }

func optionalMinutes(seconds *float64) *float64 {
	if seconds == nil {
		return nil
	}
	value := minutes(*seconds)
	return &value
}

func SleepPhase(digit rune) wearable.SleepStage {
	switch digit {
	case '1':
		return wearable.Deep
	case '2':
		return wearable.Light
	case '3':
		return wearable.REM
	case '4':
		return wearable.Awake
	default:
		return wearable.Unknown
	}
}

func DecodeHypnogram(hypnogram, bedtime string) []wearable.SleepStageSegment {
	const segment = 5 * time.Minute
	const iso = "2006-01-02T15:04:05.000Z"
	start, err := time.Parse(time.RFC3339Nano, bedtime)
	steps := []rune(hypnogram)
	if err != nil || len(steps) == 0 || len(steps) > 24*12 {
		return nil
	}
	var result []wearable.SleepStageSegment
	run := 0
	for end := 1; end <= len(steps); end++ {
		phase := SleepPhase(steps[run])
		if end == len(steps) || SleepPhase(steps[end]) != phase {
			result = append(result, wearable.SleepStageSegment{Stage: phase, Start: start.Add(time.Duration(run) * segment).UTC().Format(iso),
				End: start.Add(time.Duration(end) * segment).UTC().Format(iso), DurationSeconds: float64(end-run) * segment.Seconds()})
			run = end
		}
	}
	return result
}

func (p *Provider) GetDailyHeartRate(ctx context.Context, userID string, date wearable.Date) (wearable.HeartRateSummary, error) {
	if _, err := date.Parse(); err != nil {
		return wearable.HeartRateSummary{}, err
	}
	type sample struct {
		BPM float64 `json:"bpm"`
	}
	resp, err := wearablewire.Get[collection[sample]](ctx, p.session, userID, "/usercollection/heartrate", url.Values{
		"start_datetime": {string(date) + "T00:00:00+00:00"}, "end_datetime": {string(date) + "T23:59:59+00:00"},
	})
	if err != nil {
		return wearable.HeartRateSummary{}, err
	}
	result := wearable.HeartRateSummary{Date: date}
	for _, sample := range resp.Data {
		if sample.BPM > 0 && (result.RestingHeartRate == nil || sample.BPM < *result.RestingHeartRate) {
			bpm := sample.BPM
			result.RestingHeartRate = &bpm
		}
	}
	return result, nil
}

// GetWeight returns an empty result because Oura has no weight log endpoint.
func (*Provider) GetWeight(context.Context, string, wearable.DateRange) ([]wearable.WeightEntry, error) {
	return []wearable.WeightEntry{}, nil
}
