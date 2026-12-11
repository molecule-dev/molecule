package inprocess

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/cron"
	"github.com/molecule-dev/molecule/go/core/logger"
)

func TestCalendarMatchesNodeCronFixtures(t *testing.T) {
	// Generated with the TypeScript bond's locked node-cron 4.6.0 TimeMatcher.
	for _, example := range []struct {
		rule, zone, from, expected string
	}{
		{"0 3 2-4 * tue", "UTC", "2026-01-01T00:00:00Z", "2026-02-03T03:00:00Z"},
		{"0 */2 22-4/2 * * 5-7", "UTC", "2026-01-02T22:59:59Z", "2026-01-03T00:00:00Z"},
		{"0 8 L-2 * *", "UTC", "2026-02-01T00:00:00Z", "2026-02-26T08:00:00Z"},
		{"0 8 LW * *", "UTC", "2026-02-01T00:00:00Z", "2026-02-27T08:00:00Z"},
		{"30 9 1W * ?", "UTC", "2026-08-01T00:00:00Z", "2026-08-03T09:30:00Z"},
		{"0 8 ? * mon#3", "UTC", "2026-01-01T00:00:00Z", "2026-01-19T08:00:00Z"},
		{"0 8 * FEBRUARY 5L", "UTC", "2026-01-01T00:00:00Z", "2026-02-27T08:00:00Z"},
		{"0 8 * * 7", "UTC", "2026-01-01T00:00:00Z", "2026-01-04T08:00:00Z"},
		{"@MIDNIGHT", "Asia/Tokyo", "2026-01-01T00:00:00Z", "2026-01-01T15:00:00Z"},
		{"30 2 * * *", "America/New_York", "2026-03-08T00:00:00Z", "2026-03-09T06:30:00Z"},
		{"30 1 * * *", "America/New_York", "2026-11-01T04:00:00Z", "2026-11-01T05:30:00Z"},
		{"30 1 * * *", "America/New_York", "2026-11-01T05:30:00Z", "2026-11-02T06:30:00Z"},
		{"* * * * *", "America/New_York", "2026-11-01T06:20:00Z", "2026-11-01T07:00:00Z"},
		{"0 2 * * *", "Australia/Lord_Howe", "2026-10-03T12:00:00Z", "2026-10-04T15:00:00Z"},
		{"0 */5 * * * *", "Asia/Kathmandu", "2026-02-01T00:02:52Z", "2026-02-01T00:05:00Z"},
		{"0 0 29 2 *", "UTC", "2096-02-29T00:00:00Z", "2104-02-29T00:00:00Z"},
	} {
		t.Run(example.rule, func(t *testing.T) {
			calendar, err := parseCalendar(example.rule, example.zone)
			if err != nil {
				t.Fatal(err)
			}
			from, _ := time.Parse(time.RFC3339, example.from)
			if at := calendar.Next(from).UTC().Format(time.RFC3339); at != example.expected {
				t.Errorf("next run %s, expected %s", at, example.expected)
			}
		})
	}
}

func TestCronJobLifecycle(t *testing.T) {
	p, err := New(Config{Timezone: "UTC"})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	defer func() { _ = p.Close(ctx) }()
	var runs atomic.Int32
	handler := func(context.Context) error { runs.Add(1); return nil }
	id, err := p.Schedule(ctx, "go-manual", "0 0 1 1 *", handler, cron.Options{RunOnInit: true, MaxRuns: 2})
	if err != nil || len(p.List()) != 1 || runs.Load() != 1 {
		t.Fatal("job registration did not perform its initial run")
	}
	if p.Pause(id) != nil || p.List()[0].Status != cron.Paused || !p.List()[0].NextRun.IsZero() {
		t.Fatal("pausing did not stop the next scheduled run")
	}
	if p.Resume(id) != nil || p.List()[0].Status != cron.Active || p.List()[0].NextRun.IsZero() {
		t.Fatal("resuming did not restore the next scheduled run")
	}
	if p.RunNow(ctx, id) != nil || !errors.Is(p.RunNow(ctx, id), cron.ErrComplete) || p.List()[0].Status != cron.Completed ||
		!p.List()[0].NextRun.IsZero() || runs.Load() != 2 || p.List()[0].LastRun.IsZero() {
		t.Fatal("manual runs did not enforce the job's execution cap")
	}
	if p.Cancel(id) != nil || len(p.List()) != 0 || !errors.Is(p.Cancel(id), cron.ErrNotFound) {
		t.Fatal("cancel did not remove the job")
	}
	if _, err := p.Schedule(ctx, "go-invalid", "every day", handler, cron.Options{}); err == nil || !strings.Contains(err.Error(), "go-invalid") {
		t.Fatal("invalid expressions were not reported as job configuration errors")
	}
	id, err = p.Schedule(ctx, "go-window", "* * * * * *", handler, cron.Options{
		Start: time.Now().Add(time.Hour), End: time.Now().Add(time.Hour + 20*time.Second),
	})
	if err != nil || time.Until(p.List()[0].NextRun) < time.Hour-time.Second || p.Cancel(id) != nil {
		t.Fatal("scheduled start window was not respected")
	}
}

func TestCronOverlapFailureAndShutdown(t *testing.T) {
	p, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	first, second := make(chan struct{}), make(chan struct{})
	var starts atomic.Int32
	id, err := p.Schedule(ctx, "go-tick", "* * * * * *", func(ctx context.Context) error {
		switch starts.Add(1) {
		case 1:
			close(first)
			return errors.New("go-fixture transient failure")
		case 2:
			close(second)
			<-ctx.Done()
		}
		return nil
	}, cron.Options{NoOverlap: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = p.Close(ctx) }()
	for _, started := range []chan struct{}{first, second} {
		select {
		case <-started:
		case <-ctx.Done():
			t.Fatal("job did not recover from a transient failure")
		}
	}
	if !errors.Is(p.RunNow(ctx, id), cron.ErrBusy) || p.List()[0].Status != cron.Active {
		t.Fatal("active slow job overlapped or was disabled after a failure")
	}
	select {
	case <-time.After(1100 * time.Millisecond):
	case <-ctx.Done():
		t.Fatal("job test ran out of time")
	}
	if starts.Load() != 2 || p.Close(ctx) != nil {
		t.Fatal("slow jobs overlapped or provider shutdown did not cancel its handlers")
	}
}

func TestCronFailedInitialRunKeepsOneSchedule(t *testing.T) {
	var log bytes.Buffer
	logging := logger.NewProxy(nil, &log)
	if err := logging.SetLevel(logger.Error); err != nil {
		t.Fatal(err)
	}
	provider, err := New(Config{Timezone: "UTC", Logger: logging})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = provider.Close(t.Context()) }()
	transient := errors.New("private synthetic callback diagnostic")
	var attempts int
	id, err := provider.Schedule(t.Context(), "go-initial-failure", "0 0 1 1 *", func(context.Context) error {
		attempts++
		return transient
	}, cron.Options{RunOnInit: true, MaxRuns: 2})
	if err != nil || id == "" || attempts != 1 {
		t.Fatalf("initial callback changed the registration outcome: id=%q attempts=%d err=%v", id, attempts, err)
	}
	rows := provider.List()
	if len(rows) != 1 || rows[0].ID != id || rows[0].Status != cron.Active || rows[0].RunCount != 1 || rows[0].NextRun.IsZero() {
		t.Fatalf("initial callback removed or duplicated the schedule: %+v", rows)
	}
	if output := log.String(); strings.Contains(output, transient.Error()) || !strings.Contains(output, "cron job handler failed") {
		t.Fatal("automatic failure was missing or included private callback data")
	}
	if err := provider.RunNow(t.Context(), id); !errors.Is(err, transient) {
		t.Fatalf("manual execution did not return its callback error: %v", err)
	}
	final := provider.List()[0]
	raw, err := json.Marshal(final)
	if err != nil || attempts != 2 || final.Status != cron.Completed || !final.NextRun.IsZero() ||
		strings.Contains(string(raw), "nextRun") || !strings.Contains(string(raw), "lastRun") {
		t.Fatalf("completed schedule did not retain its state: %s, %v", raw, err)
	}
}
