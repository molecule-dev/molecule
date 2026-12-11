package order_test

import (
	"slices"
	"testing"

	"github.com/molecule-dev/molecule/go/resources/order"
)

func TestOrderAmountsAndTransitionsContract(t *testing.T) {
	// OrderCents half-up rounding and range checks matching TS amounts.ts.
	valid := []struct {
		raw  string
		want int64
	}{
		{"0", 0},
		{"0.004", 0},
		{"0.005", 1},
		{"10.004", 1000},
		{"10.005", 1001},
		{"19.99", 1999},
		{"1e2", 10000},
		{" 34.56 ", 3456},
		{"9999999999.99", order.MaxOrderCents},
	}
	for _, tc := range valid {
		got, err := order.OrderCents(tc.raw)
		if err != nil || got != tc.want {
			t.Fatalf("OrderCents(%q) = (%d, %v), want (%d, nil)", tc.raw, got, err, tc.want)
		}
	}
	for _, bad := range []string{"", "-0.01", "-1", `"10.00"`, "true", "null", "NaN", "10000000000", "9999999999.991", "1e100"} {
		if got, err := order.OrderCents(bad); err == nil {
			t.Fatalf("OrderCents(%q) unexpectedly succeeded with %d", bad, got)
		}
	}

	// ComputeSubtotal matches price * quantity with overflow and invalid item guards.
	subtotal, err := order.ComputeSubtotal([]order.Item{
		{Price: 12.50, Quantity: 2},
		{Price: 3.335, Quantity: 3}, // rounds half up to 3.34 * 3 = 10.02
	})
	if err != nil || subtotal != 3502 {
		t.Fatalf("ComputeSubtotal = (%d, %v), want (3502, nil)", subtotal, err)
	}
	if _, err := order.ComputeSubtotal([]order.Item{{Price: -1, Quantity: 1}}); err == nil {
		t.Fatal("ComputeSubtotal accepted negative price")
	}
	if _, err := order.ComputeSubtotal([]order.Item{{Price: 1, Quantity: 0}}); err == nil {
		t.Fatal("ComputeSubtotal accepted zero quantity")
	}

	// Status lifecycle tables match TS ORDER_STATUSES, STATUS_TRANSITIONS, BUYER_ALLOWED_TRANSITIONS.
	wantStatuses := []order.Status{
		order.Pending, order.Confirmed, order.Processing,
		order.Shipped, order.Delivered, order.Cancelled, order.Refunded,
	}
	if got := order.Statuses(); !slices.Equal(got, wantStatuses) {
		t.Fatalf("Statuses() = %v, want %v", got, wantStatuses)
	}
	if !order.CanTransition(order.Pending, order.Confirmed) ||
		!order.CanTransition(order.Pending, order.Cancelled) ||
		!order.CanTransition(order.Confirmed, order.Processing) ||
		!order.CanTransition(order.Confirmed, order.Cancelled) ||
		!order.CanTransition(order.Processing, order.Shipped) ||
		!order.CanTransition(order.Processing, order.Cancelled) ||
		!order.CanTransition(order.Shipped, order.Delivered) ||
		!order.CanTransition(order.Delivered, order.Refunded) {
		t.Fatal("valid order lifecycle transition was rejected")
	}
	for _, illegal := range [][2]order.Status{
		{order.Pending, order.Shipped},
		{order.Pending, order.Refunded},
		{order.Shipped, order.Cancelled},
		{order.Shipped, order.Refunded},
		{order.Delivered, order.Cancelled},
		{order.Cancelled, order.Confirmed},
		{order.Refunded, order.Delivered},
	} {
		if order.CanTransition(illegal[0], illegal[1]) {
			t.Fatalf("illegal transition %s -> %s was allowed", illegal[0], illegal[1])
		}
	}
	if got := order.BuyerAllowedTransitions(order.Pending); !slices.Equal(got, []order.Status{order.Cancelled}) {
		t.Fatalf("BuyerAllowedTransitions(pending) = %v, want [cancelled]", got)
	}
	for _, s := range []order.Status{order.Confirmed, order.Processing, order.Shipped, order.Delivered, order.Cancelled, order.Refunded} {
		if len(order.BuyerAllowedTransitions(s)) != 0 {
			t.Fatalf("BuyerAllowedTransitions(%s) should be empty", s)
		}
	}
}
