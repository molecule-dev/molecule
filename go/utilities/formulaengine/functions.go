package formulaengine

import (
	"math"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

var builtins = map[string]builtin{
	"SUM": plain(aggregate("SUM")), "AVERAGE": plain(aggregate("AVERAGE")), "AVG": plain(aggregate("AVERAGE")),
	"MIN": plain(aggregate("MIN")), "MAX": plain(aggregate("MAX")),
	"COUNT": plain(aggregate("COUNT")), "COUNTA": plain(aggregate("COUNTA")),
	"COUNTIF": plain(conditionalAggregate(false)), "SUMIF": plain(conditionalAggregate(true)),
	"IF": plain(ifValue), "IFS": plain(ifsValue), "SWITCH": plain(switchValue),
	"IFERROR": plain(ifError), "AND": plain(logical(true)), "OR": plain(logical(false)), "NOT": plain(notValue),
	"ISERROR": plain(kindTest(ErrorKind)), "ISNUMBER": plain(kindTest(NumberKind)), "ISBLANK": plain(kindTest(Blank)),
	"CONCAT": plain(concat), "CONCATENATE": plain(concat),
	"LEFT": plain(textSlice("LEFT")), "RIGHT": plain(textSlice("RIGHT")), "MID": plain(textSlice("MID")),
	"LEN": plain(textOperation(func(text string) Value { return Number(float64(len(utf16.Encode([]rune(text))))) })),
	"TRIM": plain(textOperation(func(text string) Value {
		return Text(strings.Join(strings.FieldsFunc(text, validation.JavaScriptWhitespace), " "))
	})),
	"UPPER":      plain(textOperation(func(text string) Value { return Text(upper(text)) })),
	"LOWER":      plain(textOperation(func(text string) Value { return Text(lower(text)) })),
	"SUBSTITUTE": plain(substitute),
	"ROUND":      plain(mathFunction("ROUND")), "ABS": plain(mathFunction("ABS")),
	"MOD": plain(mathFunction("MOD")), "POWER": plain(mathFunction("POWER")), "SQRT": plain(mathFunction("SQRT")),
	"INT": plain(mathFunction("INT")), "CEILING": plain(mathFunction("CEILING")), "FLOOR": plain(mathFunction("FLOOR")),
	"DATE": plain(makeDate), "TODAY": today, "NOW": func(_ arguments, now func() time.Time) Value { return Date(now()) },
	"YEAR": plain(datePart("YEAR")), "MONTH": plain(datePart("MONTH")), "DAY": plain(datePart("DAY")),
	"DATEDIFF": plain(dateDiff), "DATEDIF": plain(dateDiff),
}

func plain(fn func(arguments) Value) builtin {
	return func(args arguments, _ func() time.Time) Value { return fn(args) }
}

func kindTest(kind Kind) func(arguments) Value {
	return func(args arguments) Value { return Boolean(args.scalar(0).kind == kind) }
}

func aggregate(name string) func(arguments) Value {
	return func(args arguments) Value {
		total, smallest, largest, count := 0.0, math.Inf(1), math.Inf(-1), 0
		for _, arg := range args {
			for _, value := range arg {
				switch name {
				case "COUNT":
					if value.kind == NumberKind || value.kind == DateKind {
						count++
					}
					continue
				case "COUNTA":
					if value.kind != Blank && (value.kind != TextKind || value.text != "") {
						count++
					}
					continue
				}
				if value.kind == ErrorKind {
					return value
				}
				if value.kind == Blank || value.kind == TextKind {
					continue
				}
				n := ToNumber(value).number
				count++
				total += n
				smallest = min(smallest, n)
				largest = max(largest, n)
			}
		}
		switch name {
		case "COUNT", "COUNTA":
			return Number(float64(count))
		case "AVERAGE":
			if count == 0 {
				return Error(DivZero, "")
			}
			return Number(total / float64(count))
		case "MIN":
			if count != 0 {
				return Number(smallest)
			}
		case "MAX":
			if count != 0 {
				return Number(largest)
			}
		}
		return Number(total)
	}
}

func condition(input Value) func(Value) bool {
	operator, expected := "=", ToText(input)
	if input.kind == DateKind {
		expected = Text("")
	}
	if expected.kind == TextKind {
		for _, prefix := range []string{"<=", ">=", "<>", "=", ">", "<"} {
			if rest, found := strings.CutPrefix(expected.text, prefix); found {
				operator, expected = prefix, Text(rest)
				break
			}
		}
		if strings.TrimFunc(expected.text, validation.JavaScriptWhitespace) != "" {
			if numeric := ToNumber(expected); numeric.kind == NumberKind {
				expected = numeric
			}
		}
		if expected.kind == TextKind && operator == "=" && strings.ContainsAny(expected.text, "*?") && len(expected.text) <= maxFormulaBytes {
			pattern := regexp.QuoteMeta(expected.text)
			pattern = strings.NewReplacer("\\*", ".*", "\\?", ".").Replace(pattern)
			if syntax, err := regexp.Compile("(?i:^(?:" + pattern + ")$)"); err == nil {
				return func(value Value) bool { return value.kind == TextKind && syntax.MatchString(value.text) }
			}
		}
	}
	return func(value Value) bool {
		comparison := Compare(value, expected)
		return comparison.kind == NumberKind && applyComparison(operator, comparison.number)
	}
}

func conditionalAggregate(sum bool) func(arguments) Value {
	return func(args arguments) Value {
		if sum && (len(args) < 2 || len(args) > 3) {
			return Error(Invalid, "SUMIF requires 2 or 3 arguments")
		}
		if !sum && len(args) != 2 {
			return Error(Invalid, "COUNTIF requires exactly 2 arguments")
		}
		criteria := args.scalar(1)
		if criteria.kind == ErrorKind {
			return criteria
		}
		test := condition(criteria)
		source, targets := args[0], args[0]
		if len(args) == 3 {
			targets = args[2]
		}
		var total float64
		for index, value := range source {
			if value.kind == ErrorKind {
				return value
			}
			if !test(value) {
				continue
			}
			if !sum {
				total++
				continue
			}
			if index < len(targets) {
				target := targets[index]
				if target.kind == ErrorKind {
					return target
				}
				if target.kind != TextKind && target.kind != Blank {
					total += ToNumber(target).number
				}
			}
		}
		return Number(total)
	}
}

func ifValue(args arguments) Value {
	if len(args) < 2 || len(args) > 3 {
		return Error(Invalid, "IF requires 2 or 3 arguments")
	}
	test := ToBoolean(args.scalar(0))
	if test.kind == ErrorKind {
		return test
	}
	if test.boolean {
		return args.scalar(1)
	}
	if len(args) == 3 {
		return args.scalar(2)
	}
	return Boolean(false)
}

func ifsValue(args arguments) Value {
	if len(args) < 2 || len(args)%2 != 0 {
		return Error(Invalid, "IFS requires pairs of (condition, value)")
	}
	for i := 0; i < len(args); i += 2 {
		test := ToBoolean(args.scalar(i))
		if test.kind == ErrorKind {
			return test
		}
		if test.boolean {
			return args.scalar(i + 1)
		}
	}
	return Error(Missing, "IFS: no condition matched")
}

func switchValue(args arguments) Value {
	if len(args) < 3 {
		return Error(Invalid, "SWITCH requires at least 3 arguments")
	}
	subject := args.scalar(0)
	if subject.kind == ErrorKind {
		return subject
	}
	i := 1
	for ; i+1 < len(args); i += 2 {
		candidate := args.scalar(i)
		if candidate.kind == ErrorKind {
			return candidate
		}
		if compared := Compare(subject, candidate); compared.kind == NumberKind && compared.number == 0 {
			return args.scalar(i + 1)
		}
	}
	if i < len(args) {
		return args.scalar(i)
	}
	return Error(Missing, "SWITCH: no case matched")
}

func ifError(args arguments) Value {
	if len(args) != 2 {
		return Error(Invalid, "IFERROR requires 2 arguments")
	}
	if first := args.scalar(0); first.kind != ErrorKind {
		return first
	}
	return args.scalar(1)
}

func logical(all bool) func(arguments) Value {
	return func(args arguments) Value {
		seen := false
		for _, arg := range args {
			for _, value := range arg {
				seen = true
				coerced := ToBoolean(value)
				if coerced.kind == ErrorKind {
					return coerced
				}
				if coerced.boolean != all {
					return coerced
				}
			}
		}
		if !seen && all {
			return Error(Invalid, "AND requires at least one argument")
		}
		if !seen {
			return Error(Invalid, "OR requires at least one argument")
		}
		return Boolean(all)
	}
}

func notValue(args arguments) Value {
	if len(args) != 1 {
		return Error(Invalid, "NOT requires exactly 1 argument")
	}
	value := ToBoolean(args.scalar(0))
	if value.kind == ErrorKind {
		return value
	}
	return Boolean(!value.boolean)
}

func concat(args arguments) Value {
	var result strings.Builder
	for _, arg := range args {
		for _, v := range arg {
			if v.kind == ErrorKind {
				return v
			}
		}
	}
	for _, arg := range args {
		for _, v := range arg {
			text := ToText(v)
			if len(text.text)+result.Len() > maxResultBytes {
				return Error(BadNum, "")
			}
			result.WriteString(text.text)
		}
	}
	return Text(result.String())
}

func textOperation(operation func(string) Value) func(arguments) Value {
	return func(args arguments) Value {
		value := ToText(args.scalar(0))
		if value.kind == ErrorKind {
			return value
		}
		return operation(value.text)
	}
}

func textSlice(name string) func(arguments) Value {
	return func(args arguments) Value {
		if name == "MID" && len(args) != 3 {
			return Error(Invalid, "MID requires 3 arguments")
		}
		text := ToText(args.scalar(0))
		if text.kind == ErrorKind {
			return text
		}
		size := Number(1)
		if len(args) >= 2 {
			size = ToNumber(args.scalar(1))
		}
		if size.kind == ErrorKind {
			return size
		}
		data := utf16.Encode([]rune(text.text))
		if name == "MID" {
			count := ToNumber(args.scalar(2))
			if count.kind == ErrorKind {
				return count
			}
			if count.number < 0 || size.number < 1 {
				return Error(Invalid, "")
			}
			start := int(min(float64(len(data)), math.Floor(size.number)-1))
			end := start + int(min(float64(len(data)-start), math.Floor(count.number)))
			return Text(string(utf16.Decode(data[start:end])))
		}
		if size.number < 0 {
			return Error(Invalid, "")
		}
		count := int(min(float64(len(data)), math.Floor(size.number)))
		if name == "RIGHT" {
			if count == 0 && size.number > 0 {
				return text
			}
			return Text(string(utf16.Decode(data[len(data)-count:])))
		}
		return Text(string(utf16.Decode(data[:count])))
	}
}

func substitute(args arguments) Value {
	if len(args) < 3 || len(args) > 4 {
		return Error(Invalid, "SUBSTITUTE requires 3 or 4 arguments")
	}
	text, old, replacement := ToText(args.scalar(0)), ToText(args.scalar(1)), ToText(args.scalar(2))
	for _, value := range []Value{text, old, replacement} {
		if value.kind == ErrorKind {
			return value
		}
	}
	if old.text == "" {
		return text
	}
	if len(args) == 3 {
		count := strings.Count(text.text, old.text)
		additional := len(replacement.text) - len(old.text)
		if additional > 0 && (len(text.text) > maxResultBytes || count > (maxResultBytes-len(text.text))/additional) {
			return Error(BadNum, "")
		}
		return Text(strings.ReplaceAll(text.text, old.text, replacement.text))
	}
	instance := ToNumber(args.scalar(3))
	if instance.kind == ErrorKind {
		return instance
	}
	if instance.number < 1 {
		return Error(Invalid, "")
	}
	remaining, start := text.text, 0
	for nth := 1.0; ; nth++ {
		at := strings.Index(remaining, old.text)
		if at < 0 {
			return text
		}
		start += at
		end := start + len(old.text)
		if nth == math.Floor(instance.number) {
			if len(text.text)-len(old.text)+len(replacement.text) > maxResultBytes {
				return Error(BadNum, "")
			}
			return Text(text.text[:start] + replacement.text + text.text[end:])
		}
		start = end
		remaining = text.text[end:]
	}
}
