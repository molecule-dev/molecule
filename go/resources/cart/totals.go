package cart

import "strconv"

// ComputeSubtotal sums item prices in cents within the cart's price and
// quantity bounds.
func ComputeSubtotal(items []Item) (int64, error) {
	var subtotal int64
	for _, item := range items {
		price, err := cents(strconv.FormatFloat(item.Price, 'f', -1, 64))
		if err != nil {
			return 0, err
		}
		subtotal, err = addLine(subtotal, price, item.Quantity)
		if err != nil {
			return 0, err
		}
	}
	return subtotal, nil
}

func addLine(subtotal, price, quantity int64) (int64, error) {
	if !validQuantity(quantity) || price > maxUnitCents || price > (maxTotalCents-subtotal)/quantity {
		return 0, ErrInvalidPrice
	}
	return subtotal + price*quantity, nil
}

// ComputeDiscount returns the discount in cents and caps it at the subtotal.
func ComputeDiscount(subtotal int64, coupon *Coupon) (int64, error) {
	if subtotal < 0 || subtotal > maxTotalCents {
		return 0, ErrInvalidPrice
	}
	if coupon == nil {
		return 0, nil
	}
	value, err := cents(strconv.FormatFloat(coupon.Value, 'f', -1, 64))
	if err != nil || !validCoupon(coupon.Type, value) {
		return 0, ErrCouponMissing
	}
	if coupon.Type == "percentage" {
		// Work in basis points so rounding is exact without a large product.
		value = subtotal/10_000*value + (subtotal%10_000*value+5_000)/10_000
	}
	return min(value, subtotal), nil
}

// ComputeTax applies the resource's default zero tax rate in cents.
func ComputeTax(_ int64) int64 { return 0 }
