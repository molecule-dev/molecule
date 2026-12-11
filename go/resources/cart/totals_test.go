package cart

import (
	"errors"
	"math"
	"testing"
)

func TestCartTotalsInCents(t *testing.T) {
	items := []Item{{Price: 3.35, Quantity: 3}, {Price: 0.01, Quantity: 2}}
	subtotal, err := ComputeSubtotal(items)
	if err != nil || subtotal != 1007 {
		t.Fatalf("subtotal = %d, %v", subtotal, err)
	}
	for _, test := range []struct {
		coupon *Coupon
		value  int64
	}{{nil, 0}, {&Coupon{Type: "percentage", Value: 12.5}, 126}, {&Coupon{Type: "fixed", Value: 500}, subtotal}} {
		value, err := ComputeDiscount(subtotal, test.coupon)
		if err != nil || value != test.value {
			t.Fatalf("discount = %d, %v, want %d", value, err, test.value)
		}
		if ComputeTax(subtotal-value) != 0 {
			t.Fatal("the default tax rate changed")
		}
	}
	if value, err := ComputeDiscount(maxTotalCents, &Coupon{Type: "percentage", Value: 100}); err != nil || value != maxTotalCents {
		t.Fatalf("100%% of a large subtotal = %d, %v", value, err)
	}
}

func TestCartTotalsRejectInvalidInput(t *testing.T) {
	for _, item := range []Item{
		{Price: 3, Quantity: 0}, {Price: -1, Quantity: 3}, {Price: 1.001, Quantity: 2},
		{Price: math.Inf(1), Quantity: 1}, {Price: money(maxUnitCents), Quantity: 2_147_483_647},
	} {
		if _, err := ComputeSubtotal([]Item{item}); !errors.Is(err, ErrInvalidPrice) {
			t.Fatalf("invalid item %+v returned %v", item, err)
		}
	}
	if _, err := ComputeDiscount(100, &Coupon{Type: "percentage", Value: 100.01}); !errors.Is(err, ErrCouponMissing) {
		t.Fatalf("out-of-range coupon returned %v", err)
	}
}
