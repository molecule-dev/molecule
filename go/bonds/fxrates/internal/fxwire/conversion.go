package fxwire

import (
	"context"
	"math"

	"github.com/molecule-dev/molecule/go/core/fxrates"
)

// ConvertReference applies the reference-rate ratio to caller-selected units.
func ConvertReference(ctx context.Context, client *fxrates.Client, amount int64, from, to string, options fxrates.Options) (int64, error) {
	const maximumExactAmount = 1<<53 - 1
	if amount < -maximumExactAmount || amount > maximumExactAmount {
		return 0, fxrates.ErrOverflow
	}
	rate, err := client.GetRate(ctx, from, to, options)
	if err != nil {
		return 0, err
	}
	value := float64(amount) * rate
	rounded := math.Floor(value)
	if value-rounded >= .5 {
		rounded++
	}
	if rounded < -1<<63 || rounded >= 1<<63 {
		return 0, fxrates.ErrOverflow
	}
	return int64(rounded), nil
}
