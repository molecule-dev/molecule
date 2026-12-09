package analytics

import (
	"context"
	"reflect"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const (
	failureCategory     = "analytics-bond-failure"
	failureInterval     = 30 * time.Second
	failureTimeout      = 2 * time.Second
	maxFailureClasses   = 5000
	maxFailureSends     = 8
	maxFailureTextUnits = 500
)

// BondFailure reports a failed vendor operation. ErrorName, Message and Detail
// are optional and must contain only public diagnostic text.
type BondFailure struct {
	Bond, Operation string
	Cause           error
	ErrorName       string // Stable classification. Defaults to the type of Cause.
	Message, Detail string
}

type failureClass struct{ bond, operation, errorName string }

type failureThrottle struct {
	mu     sync.Mutex
	recent map[failureClass]time.Time
	slots  chan struct{}
}

// TrackBondFailure sends a best-effort, throttled diagnostic for the active app.
func TrackBondFailure(ctx context.Context, registry *bond.Registry, failure BondFailure) {
	if failure.Bond == "" || failure.Operation == "" {
		return
	}
	provider, err := GetProvider(registry)
	if err != nil {
		return
	}
	state, ok := bond.Get[*failureThrottle](registry, failureCategory)
	if !ok {
		state = &failureThrottle{recent: make(map[failureClass]time.Time), slots: make(chan struct{}, maxFailureSends)}
		if err := bond.Register(registry, failureCategory, state); err != nil {
			state, ok = bond.Get[*failureThrottle](registry, failureCategory)
			if !ok {
				return
			}
		}
	}
	errorName := boundedFailureText(failure.ErrorName)
	if errorName == "" {
		errorName = failureType(failure.Cause)
	}
	class := failureClass{failure.Bond, failure.Operation, errorName}
	select {
	case state.slots <- struct{}{}:
	default:
		return
	}
	if !state.allow(class, time.Now()) {
		<-state.slots
		return
	}
	properties := Properties{"bond": class.bond, "operation": class.operation, "errorName": class.errorName}
	if failure.Message != "" {
		properties["message"] = boundedFailureText(failure.Message)
	}
	if failure.Detail != "" {
		properties["detail"] = boundedFailureText(failure.Detail)
	}
	go func() {
		defer func() {
			<-state.slots
			_ = recover()
		}()
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), failureTimeout)
		defer cancel()
		_ = provider.Track(ctx, Event{Name: "bond.failure", Properties: properties})
	}()
}

// ResetBondFailureThrottleForTests clears the current app's throttle history.
func ResetBondFailureThrottleForTests(registry *bond.Registry) {
	if registry != nil {
		if state, ok := bond.Get[*failureThrottle](registry, failureCategory); ok {
			state.mu.Lock()
			clear(state.recent)
			state.mu.Unlock()
		}
	}
}

func (state *failureThrottle) allow(class failureClass, now time.Time) bool {
	state.mu.Lock()
	defer state.mu.Unlock()
	if previous, exists := state.recent[class]; exists && now.Sub(previous) < failureInterval {
		return false
	}
	if len(state.recent) >= maxFailureClasses {
		var oldest time.Time
		var victim failureClass
		for name, seen := range state.recent {
			if now.Sub(seen) >= failureInterval {
				delete(state.recent, name)
			} else if oldest.IsZero() || seen.Before(oldest) {
				oldest, victim = seen, name
			}
		}
		if len(state.recent) >= maxFailureClasses {
			delete(state.recent, victim)
		}
	}
	state.recent[class] = now
	return true
}

func failureType(err error) string {
	if err == nil {
		return "unknown"
	}
	category := reflect.TypeOf(err)
	if category.Kind() == reflect.Pointer {
		category = category.Elem()
	}
	if name := category.Name(); name != "" && category.PkgPath() != "errors" && category.PkgPath() != "fmt" {
		return name
	}
	return "Error"
}

func boundedFailureText(text string) string {
	units := 0
	for offset, point := range text {
		units++
		if point > 0xffff {
			units++
		}
		if units > maxFailureTextUnits {
			return strings.Clone(text[:offset])
		}
	}
	return text
}
