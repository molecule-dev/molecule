package redis

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/queue"
)

type settlementQueue struct {
	queue.Queue
	delivery queue.Delivery
}

func (q settlementQueue) Receive(context.Context, queue.ReceiveOptions) ([]queue.Delivery, error) {
	return []queue.Delivery{q.delivery}, nil
}

type settlementDelivery struct {
	queue.Delivery
	ack func() error
}

func (d settlementDelivery) Ack(context.Context) error { return d.ack() }

func TestSubscriptionReportsCancellationWhenCloseInterruptsSettlement(t *testing.T) {
	settlementErr := errors.New("broker interrupted settlement")
	for _, test := range []struct {
		name      string
		close     bool
		wantError error
	}{
		{"during shutdown", true, context.Canceled},
		{"while running", false, settlementErr},
	} {
		t.Run(test.name, func(t *testing.T) {
			parent, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			lifetime, closeProvider := context.WithCancel(t.Context())
			defer closeProvider()
			source := settlementQueue{delivery: settlementDelivery{ack: func() error {
				if test.close {
					closeProvider()
				}
				return settlementErr
			}}}
			sub, err := subscribe(parent, lifetime, source, queue.ReceiveOptions{}, func(context.Context, queue.Delivery) error { return nil })
			if err != nil {
				t.Fatal(err)
			}
			defer sub.Stop()
			select {
			case err := <-sub.Done:
				if !errors.Is(err, test.wantError) {
					t.Fatalf("terminal error = %v, want %v", err, test.wantError)
				}
			case <-parent.Done():
				t.Fatal("worker did not stop")
			}
		})
	}
}
