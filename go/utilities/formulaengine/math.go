package formulaengine

import (
	"math"
	"strings"
	"time"
)

func mathFunction(name string) func(arguments) Value {
	return func(args arguments) Value {
		if (name == "MOD" || name == "POWER") && len(args) != 2 {
			return Error(Invalid, name+" requires 2 arguments")
		}
		first := ToNumber(args.scalar(0))
		if first.kind == ErrorKind {
			return first
		}
		n := first.number
		switch name {
		case "ABS":
			return Number(math.Abs(n))
		case "SQRT":
			return Number(math.Sqrt(n))
		case "INT":
			return Number(math.Floor(n))
		}
		second := Number(0)
		if name == "FLOOR" || name == "CEILING" {
			second = Number(1)
		}
		if len(args) > 1 {
			second = ToNumber(args.scalar(1))
		}
		if second.kind == ErrorKind {
			return second
		}
		scale := second.number
		switch name {
		case "ROUND":
			factor := math.Pow(10, math.Floor(scale))
			return Number(math.Floor(n*factor+.5) / factor)
		case "POWER":
			return Number(math.Pow(n, scale))
		case "CEILING":
			if scale == 0 {
				return Number(0)
			}
			return Number(math.Ceil(n/scale) * scale)
		case "FLOOR":
			if scale == 0 {
				return Error(DivZero, "")
			}
			return Number(math.Floor(n/scale) * scale)
		default:
			if scale == 0 {
				return Error(DivZero, "")
			}
			return Number(n - scale*math.Floor(n/scale))
		}
	}
}

func makeDate(args arguments) Value {
	if len(args) != 3 {
		return Error(Invalid, "DATE requires 3 arguments")
	}
	var part [3]float64
	for i := range part {
		value := ToNumber(args.scalar(i))
		if value.kind == ErrorKind {
			return value
		}
		if math.Abs(value.number) > 100000000 {
			return Error(BadNum, "")
		}
		part[i] = value.number
	}
	if part[0] < 100 {
		part[0] += 1900
	}
	year := int(part[0])
	if year >= 0 && year < 100 {
		year += 1900
	}
	value := time.Date(year, time.Month(math.Floor(part[1])), int(math.Floor(part[2])), 0, 0, 0, 0, time.UTC)
	if math.Abs(float64(value.UnixMilli())) > 8.64e15 {
		return Error(BadNum, "")
	}
	return Date(value)
}

func today(_ arguments, now func() time.Time) Value {
	year, month, day := now().UTC().Date()
	return Date(time.Date(year, month, day, 0, 0, 0, 0, time.UTC))
}

func asDate(value Value) Value {
	if value.kind == DateKind || value.kind == ErrorKind {
		return value
	}
	value = ToNumber(value)
	if value.kind == ErrorKind {
		return value
	}
	if result, ok := SerialToDate(value.number); ok {
		return Date(result)
	}
	return Error(BadNum, "")
}

func datePart(name string) func(arguments) Value {
	return func(args arguments) Value {
		value := asDate(args.scalar(0))
		if value.kind == ErrorKind {
			return value
		}
		year, month, day := value.date.Date()
		switch name {
		case "YEAR":
			return Number(float64(year))
		case "MONTH":
			return Number(float64(month))
		default:
			return Number(float64(day))
		}
	}
}

func dateDiff(args arguments) Value {
	if len(args) != 3 {
		return Error(Invalid, "DATEDIFF requires 3 arguments")
	}
	for i := range args {
		if value := args.scalar(i); value.kind == ErrorKind {
			return value
		}
	}
	start, end, unit := asDate(args.scalar(0)), asDate(args.scalar(1)), ToText(args.scalar(2))
	for _, value := range []Value{start, end, unit} {
		if value.kind == ErrorKind {
			return value
		}
	}
	diff := end.date.UnixMilli() - start.date.UnixMilli()
	switch strings.ToUpper(unit.text) {
	case "D":
		return Number(float64(diff / serialDayMillis))
	case "H":
		return Number(float64(diff / 3600000))
	case "MIN":
		return Number(float64(diff / 60000))
	case "S":
		return Number(float64(diff / 1000))
	case "M":
		years := end.date.Year() - start.date.Year()
		months := years*12 + int(end.date.Month()-start.date.Month())
		if end.date.Day() < start.date.Day() {
			months--
		}
		return Number(float64(months))
	case "Y":
		years := end.date.Year() - start.date.Year()
		if end.date.Month() < start.date.Month() || end.date.Month() == start.date.Month() && end.date.Day() < start.date.Day() {
			years--
		}
		return Number(float64(years))
	default:
		return Error(BadNum, "Unknown unit: "+strings.ToUpper(unit.text))
	}
}
