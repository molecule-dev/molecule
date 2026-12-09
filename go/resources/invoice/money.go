package invoice

import (
	"fmt"
	"math"
	"math/big"
	"strconv"
	"strings"
)

const maxCents = 999_999_999_999
const maxAmount = float64(maxCents) / 100

func nonnegative(value float64) bool { return value >= 0 && !math.IsInf(value, 0) }

// decimalAmount recovers the shortest base-10 representation of a finite wire number.
func decimalAmount(value float64) *big.Rat {
	amount, _ := new(big.Rat).SetString(strconv.FormatFloat(value, 'g', -1, 64))
	return amount
}

func roundedCents(amount *big.Rat) (int64, bool) {
	scaled := new(big.Rat).Mul(amount, big.NewRat(100, 1))
	scaled.Add(scaled, big.NewRat(1, 2))
	cents := new(big.Int).Quo(scaled.Num(), scaled.Denom())
	if !cents.IsInt64() || cents.Int64() > maxCents {
		return 0, false
	}
	return cents.Int64(), true
}

func round(n float64) float64 {
	cents, _ := roundedCents(decimalAmount(n))
	return float64(cents) / 100
}

func amountOverflow(field string) error {
	const message = "Invoice amount exceeds the supported range"
	return &rejectedInput{"invoice.invalidAmount", message, &InvalidInput{field, "too_big", message}}
}

// ComputeTotals uses decimal arithmetic until the subtotal and tax are rounded
// to cents, matching the rounding boundaries of the published invoice service.
func ComputeTotals(items []LineItem, taxRate float64) (Totals, error) {
	if !nonnegative(taxRate) || taxRate > 100 {
		return Totals{}, &InvalidInput{"tax_rate", "invalid_type", "Expected a tax rate from 0 to 100"}
	}
	sum := new(big.Rat)
	for i, item := range items {
		field := fmt.Sprintf("items.%d.", i)
		if item.Description == "" || strings.ContainsRune(item.Description, 0) {
			return Totals{}, &InvalidInput{field + "description", "too_small", "Expected a nonempty description"}
		}
		if !nonnegative(item.Quantity) || item.Quantity == 0 {
			return Totals{}, &InvalidInput{field + "quantity", "too_small", "Expected a positive quantity"}
		}
		if item.Quantity > maxAmount {
			return Totals{}, &InvalidInput{field + "quantity", "too_big", "Quantity exceeds the supported range"}
		}
		if !nonnegative(item.UnitPrice) {
			return Totals{}, &InvalidInput{field + "unit_price", "too_small", "Expected a nonnegative unit price"}
		}
		if item.UnitPrice > maxAmount {
			return Totals{}, &InvalidInput{field + "unit_price", "too_big", "Unit price exceeds the supported range"}
		}
		product := new(big.Rat).Mul(decimalAmount(item.Quantity), decimalAmount(item.UnitPrice))
		sum.Add(sum, product)
	}
	subtotal, valid := roundedCents(sum)
	if !valid {
		return Totals{}, amountOverflow("items")
	}
	taxValue := new(big.Rat).Mul(big.NewRat(subtotal, 10_000), decimalAmount(taxRate))
	tax, valid := roundedCents(taxValue)
	if !valid || subtotal+tax > maxCents {
		return Totals{}, amountOverflow("items")
	}
	return Totals{Subtotal: float64(subtotal) / 100, TaxAmount: float64(tax) / 100, Total: float64(subtotal+tax) / 100}, nil
}
