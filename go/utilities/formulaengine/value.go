// Package formulaengine evaluates spreadsheet expressions and tracks cell dependencies.
package formulaengine

import (
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type ErrorCode string

const (
	DivZero ErrorCode = "#DIV/0!"
	Invalid ErrorCode = "#VALUE!"
	BadRef  ErrorCode = "#REF!"
	BadName ErrorCode = "#NAME?"
	BadNum  ErrorCode = "#NUM!"
	Missing ErrorCode = "#N/A"
	Cycle   ErrorCode = "#CIRC!"
)

type Kind uint8

const (
	Blank Kind = iota
	NumberKind
	TextKind
	BooleanKind
	DateKind
	ErrorKind
)

// Value is a spreadsheet scalar. Its zero value is an empty cell.
type Value struct {
	kind    Kind
	number  float64
	text    string
	boolean bool
	date    time.Time
	code    ErrorCode
}

func Number(n float64) Value {
	if math.IsNaN(n) || math.IsInf(n, 0) {
		return Error(BadNum, "")
	}
	return Value{kind: NumberKind, number: n}
}

func Text(s string) Value    { return Value{kind: TextKind, text: s} }
func Boolean(b bool) Value   { return Value{kind: BooleanKind, boolean: b} }
func Date(t time.Time) Value { return Value{kind: DateKind, date: t.UTC().Truncate(time.Millisecond)} }
func Error(code ErrorCode, message string) Value {
	return Value{kind: ErrorKind, code: code, text: message}
}

func (v Value) Kind() Kind                  { return v.kind }
func (v Value) Float64() (float64, bool)    { return v.number, v.kind == NumberKind }
func (v Value) StringValue() (string, bool) { return v.text, v.kind == TextKind }
func (v Value) Bool() (bool, bool)          { return v.boolean, v.kind == BooleanKind }
func (v Value) Time() (time.Time, bool)     { return v.date, v.kind == DateKind }
func (v Value) ErrorCode() ErrorCode        { return v.code }
func (v Value) IsError() bool               { return v.kind == ErrorKind }
func (v Value) ErrorMessage() string {
	if v.kind == ErrorKind {
		return v.text
	}
	return ""
}

// FirstError returns the earliest scalar error, in input order.
func FirstError(values []Value) (Value, bool) {
	for _, value := range values {
		if value.IsError() {
			return value, true
		}
	}
	return Value{}, false
}

func (v Value) MarshalJSON() ([]byte, error) {
	switch v.kind {
	case NumberKind:
		return json.Marshal(v.number)
	case TextKind:
		return json.Marshal(v.text)
	case BooleanKind:
		return json.Marshal(v.boolean)
	case DateKind:
		return json.Marshal(v.date.Format("2006-01-02T15:04:05.000Z"))
	case ErrorKind:
		result := map[string]string{"type": "error", "code": string(v.code)}
		if v.text != "" {
			result["message"] = v.text
		}
		return json.Marshal(result)
	default:
		return []byte("null"), nil
	}
}

const serialDayMillis = 86400000

var excelEpochMillis = time.Date(1899, 12, 30, 0, 0, 0, 0, time.UTC).UnixMilli()

func DateToSerial(date time.Time) float64 {
	return (float64(date.UnixMilli()) - float64(excelEpochMillis)) / serialDayMillis
}

func SerialToDate(serial float64) (time.Time, bool) {
	millis := float64(excelEpochMillis) + serial*serialDayMillis
	if math.IsNaN(millis) || math.Abs(millis) > 8.64e15 {
		return time.Time{}, false
	}
	return time.UnixMilli(int64(millis)).UTC(), true
}

func ToNumber(v Value) Value {
	switch v.kind {
	case NumberKind, ErrorKind:
		return v
	case Blank:
		return Number(0)
	case BooleanKind:
		if v.boolean {
			return Number(1)
		}
		return Number(0)
	case DateKind:
		return Number(DateToSerial(v.date))
	case TextKind:
		if number := validation.QueryNumber(v.text); !math.IsNaN(number) && !math.IsInf(number, 0) {
			return Number(number)
		}
		return Error(Invalid, `Cannot coerce "`+v.text+`" to number`)
	default:
		return Error(Invalid, "")
	}
}

func ToText(v Value) Value {
	switch v.kind {
	case TextKind, ErrorKind:
		return v
	case Blank:
		return Text("")
	case BooleanKind:
		if v.boolean {
			return Text("TRUE")
		}
		return Text("FALSE")
	case NumberKind:
		if v.number == 0 {
			return Text("0")
		}
		format := byte('f')
		if magnitude := math.Abs(v.number); magnitude < 1e-6 || magnitude >= 1e21 {
			format = 'e'
		}
		result := strconv.FormatFloat(v.number, format, -1, 64)
		return Text(strings.Replace(result, "e-0", "e-", 1))
	case DateKind:
		return Text(v.date.Format("2006-01-02T15:04:05.000Z"))
	default:
		return Error(Invalid, "")
	}
}

func ToBoolean(v Value) Value {
	switch v.kind {
	case BooleanKind, ErrorKind:
		return v
	case Blank:
		return Boolean(false)
	case NumberKind:
		return Boolean(v.number != 0)
	case TextKind:
		switch upper(strings.TrimFunc(v.text, validation.JavaScriptWhitespace)) {
		case "TRUE":
			return Boolean(true)
		case "FALSE":
			return Boolean(false)
		}
		return Error(Invalid, `Cannot coerce "`+v.text+`" to boolean`)
	default:
		return Error(Invalid, "")
	}
}

func upper(text string) string {
	return cases.Upper(language.Und).String(text)
}

func lower(text string) string {
	return cases.Lower(language.Und).String(text)
}

func Compare(left, right Value) Value {
	if left.kind == ErrorKind {
		return left
	}
	if right.kind == ErrorKind {
		return right
	}
	if left.kind == TextKind {
		if right.kind == TextKind {
			a := utf16.Encode([]rune(upper(left.text)))
			b := utf16.Encode([]rune(upper(right.text)))
			return Number(float64(slices.Compare(a, b)))
		}
		return Number(1)
	}
	if right.kind == TextKind && left.kind != DateKind {
		return Number(-1)
	}
	l, r := ToNumber(left), ToNumber(right)
	if r.kind == ErrorKind {
		return r
	}
	switch {
	case l.number < r.number:
		return Number(-1)
	case l.number > r.number:
		return Number(1)
	default:
		return Number(0)
	}
}
