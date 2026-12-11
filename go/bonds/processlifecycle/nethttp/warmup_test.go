package nethttp_test

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/processlifecycle/nethttp"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

func TestWarmupGateConcurrentStepsAndReports(t *testing.T) {
	var messages bytes.Buffer
	gate, err := nethttp.NewWarmupGate(nethttp.WarmupGateOptions{
		Timeout: time.Second,
		Logger:  slog.New(slog.NewTextHandler(&messages, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	remove, err := gate.RegisterStep(processlifecycle.WarmupStep{Name: "left", Run: func(context.Context) error {
		return errors.New("unregistered callback should never run")
	}})
	if err != nil {
		t.Fatal(err)
	}
	_, err = gate.RegisterStep(processlifecycle.WarmupStep{Name: "left", Run: func(ctx context.Context) error {
		select {
		case <-started:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}})
	if err != nil {
		t.Fatal(err)
	}
	remove()
	if gate.IsSettled() || gate.Observe(true) {
		t.Fatal("an unstarted pass opened the gate")
	}
	report, err := gate.Run(t.Context(), []processlifecycle.WarmupStep{
		{Name: "right", Run: func(context.Context) error {
			close(started)
			return nil
		}},
		{Name: "timeout", Run: func(ctx context.Context) error {
			<-ctx.Done()
			return ctx.Err()
		}},
		{Name: "failure", Run: func(context.Context) error { return errors.New("private sample failure") }},
	}, nethttp.WarmupRunOptions{Timeout: 25 * time.Millisecond})
	if err != nil || report.OK || !gate.IsSettled() || len(report.Steps) != 4 {
		t.Fatalf("warmup report = %+v, err = %v", report, err)
	}
	if report.Steps[0].Name != "left" || !report.Steps[0].OK || !report.Steps[1].OK ||
		!report.Steps[2].TimedOut || report.Steps[2].Error != "timed out after 25ms" || report.Steps[3].OK {
		t.Fatalf("warmup steps = %+v", report.Steps)
	}
	if gate.Observe(true) || !gate.Observe(true) || gate.Observe(false) || gate.Observe(true) {
		t.Fatal("a failure did not reset the consecutive pass count")
	}
	report.Steps[0].OK = false
	joined, err := gate.Run(t.Context(), nil, nethttp.WarmupRunOptions{})
	if err != nil || len(joined.Steps) != 4 || !joined.Steps[0].OK || strings.Contains(messages.String(), "private sample failure") ||
		!strings.Contains(messages.String(), "Warm-up step timed out") || !strings.Contains(messages.String(), "Warm-up step failed") {
		t.Fatal("joined report was changed or a private callback message was logged")
	}
}

func TestWarmupGateResetAndCanceledWaiter(t *testing.T) {
	gate, err := nethttp.NewWarmupGate(nethttp.WarmupGateOptions{ConsecutivePasses: 1})
	if err != nil {
		t.Fatal(err)
	}
	started, release, old := make(chan struct{}), make(chan struct{}), make(chan struct{})
	go func() {
		defer close(old)
		_, _ = gate.Run(t.Context(), []processlifecycle.WarmupStep{{Name: "old", Run: func(context.Context) error {
			close(started)
			<-release
			return nil
		}}}, nethttp.WarmupRunOptions{})
	}()
	<-started
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := gate.Run(ctx, nil, nethttp.WarmupRunOptions{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled waiter = %v", err)
	}
	gate.Reset()
	close(release)
	<-old
	if gate.IsSettled() || gate.Observe(true) {
		t.Fatal("an old pass settled the reset gate")
	}
	gate.MarkSettled()
	if !gate.Observe(true) {
		t.Fatal("manually settled gate failed its readiness threshold")
	}
	report, err := gate.Run(t.Context(), nil, nethttp.WarmupRunOptions{})
	if err != nil || !report.OK || report.Steps == nil || len(report.Steps) != 0 {
		t.Fatalf("fresh report = %+v, err = %v", report, err)
	}
}
