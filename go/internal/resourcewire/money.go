package resourcewire

import (
	"encoding/json"
	"errors"
	"math/big"
	"strconv"
	"strings"
)

// Hundredths parses a nonnegative decimal exactly as an integer with two fractional digits.
func Hundredths(raw string) (int64, error) {
	if len(raw) == 0 || len(raw) > 64 || raw[0] < '0' && raw[0] != '-' || raw[0] > '9' || !json.Valid([]byte(raw)) {
		return 0, errors.New("resource: invalid nonnegative decimal")
	}
	if exponent := strings.IndexAny(raw, "eE"); exponent >= 0 {
		power, err := strconv.Atoi(raw[exponent+1:])
		if err != nil || power < -64 || power > 64 {
			return 0, errors.New("resource: decimal exponent is out of range")
		}
	}
	value, ok := new(big.Rat).SetString(raw)
	if !ok || value.Sign() < 0 {
		return 0, errors.New("resource: invalid nonnegative decimal")
	}
	value.Mul(value, big.NewRat(100, 1))
	if !value.IsInt() || !value.Num().IsInt64() {
		return 0, errors.New("resource: value exceeds two-decimal precision")
	}
	return value.Num().Int64(), nil
}

// Decimal renders nonnegative hundredths for a SQL NUMERIC column.
func Decimal(hundredths int64) string {
	part := hundredths % 100
	fraction := strconv.FormatInt(part, 10)
	if part < 10 {
		fraction = "0" + fraction
	}
	return strconv.FormatInt(hundredths/100, 10) + "." + fraction
}
