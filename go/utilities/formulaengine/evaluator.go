package formulaengine

import (
	"math"
	"slices"
	"strings"
	"time"
)

const maxCellReads = 100000
const maxResultBytes = 1 << 20

type ResolveCell func(Coord) Value

type EvaluateOptions struct {
	Now func() time.Time
}

func Evaluate(node Node, resolve ResolveCell, options EvaluateOptions) Value {
	if resolve == nil {
		resolve = func(Coord) Value { return Value{} }
	}
	if options.Now == nil {
		options.Now = time.Now
	}
	evaluator := evaluation{resolve: resolve, now: options.Now, reads: maxCellReads, nodes: maxFormulaTokens}
	value := evaluator.evaluate(node)
	if evaluator.overBudget {
		return Error(BadNum, "formula exceeds evaluation limit")
	}
	return value
}

type evaluation struct {
	resolve    ResolveCell
	now        func() time.Time
	reads      int
	nodes      int
	overBudget bool
}

func (e *evaluation) read(coord Coord) Value {
	if e.reads <= 0 {
		e.overBudget = true
		return Error(BadNum, "")
	}
	e.reads--
	if coord.Col < 0 || coord.Row < 0 {
		return Error(BadRef, "")
	}
	return e.resolve(coord)
}

func (e *evaluation) evaluate(node Node) Value {
	if e.nodes <= 0 {
		e.overBudget = true
		return Error(BadNum, "")
	}
	e.nodes--
	switch n := node.(type) {
	case Literal:
		return n.Value
	case Reference:
		return e.read(n.Coord)
	case RangeReference:
		return e.read(n.Range.Start)
	case Unary:
		value := ToNumber(e.evaluate(n.Operand))
		if value.kind == ErrorKind {
			return value
		}
		switch n.Operator {
		case "+":
			return value
		case "-":
			return Number(-value.number)
		case "%":
			return Number(value.number / 100)
		}
	case Binary:
		left := e.evaluate(n.Left)
		if left.kind == ErrorKind {
			return left
		}
		return binary(n.Operator, left, e.evaluate(n.Right))
	case Call:
		return e.call(n)
	}
	return Error(Invalid, "")
}

func binary(operator string, left, right Value) Value {
	if right.kind == ErrorKind {
		return right
	}
	switch operator {
	case "&":
		left, right = ToText(left), ToText(right)
		if left.kind == ErrorKind {
			return left
		}
		if right.kind == ErrorKind {
			return right
		}
		if len(left.text)+len(right.text) > maxResultBytes {
			return Error(BadNum, "")
		}
		return Text(left.text + right.text)
	case "=", "<>", "<", "<=", ">", ">=":
		comparison := Compare(left, right)
		if comparison.kind == ErrorKind {
			return comparison
		}
		return Boolean(applyComparison(operator, comparison.number))
	}
	left, right = ToNumber(left), ToNumber(right)
	if left.kind == ErrorKind {
		return left
	}
	if right.kind == ErrorKind {
		return right
	}
	switch operator {
	case "+":
		return Number(left.number + right.number)
	case "-":
		return Number(left.number - right.number)
	case "*":
		return Number(left.number * right.number)
	case "/":
		if right.number == 0 {
			return Error(DivZero, "")
		}
		return Number(left.number / right.number)
	case "^":
		return Number(math.Pow(left.number, right.number))
	default:
		return Error(Invalid, "Unknown operator: "+operator)
	}
}

func applyComparison(op string, n float64) bool {
	switch op {
	case "<>":
		return n != 0
	case "<":
		return n < 0
	case "<=":
		return n <= 0
	case ">":
		return n > 0
	case ">=":
		return n >= 0
	default:
		return n == 0
	}
}

type argument []Value
type arguments []argument
type builtin func(arguments, func() time.Time) Value

func (args arguments) scalar(index int) Value {
	if index >= len(args) || len(args[index]) == 0 {
		return Value{}
	}
	return args[index][0]
}

func (e *evaluation) call(n Call) Value {
	implementation := builtins[n.Name]
	if implementation == nil {
		return Error(BadName, "Unknown function: "+n.Name)
	}
	args := make(arguments, 0, len(n.Arguments))
	for _, node := range n.Arguments {
		if e.overBudget {
			break
		}
		if cells, ok := node.(RangeReference); ok {
			var values argument
			for coord := range cells.Range.Coordinates() {
				values = append(values, e.read(coord))
				if e.overBudget {
					break
				}
			}
			args = append(args, values)
		} else {
			args = append(args, argument{e.evaluate(node)})
		}
	}
	if e.overBudget {
		return Error(BadNum, "")
	}
	return implementation(args, e.now)
}

func BuiltinNames() []string {
	names := make([]string, 0, len(builtins))
	for name := range builtins {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}

func EvaluateBuiltin(name string, values ...[]Value) Value {
	return EvaluateBuiltinWithOptions(name, EvaluateOptions{}, values...)
}

// EvaluateBuiltinWithOptions evaluates the named function with an optional clock.
func EvaluateBuiltinWithOptions(name string, options EvaluateOptions, values ...[]Value) Value {
	name = strings.ToUpper(name)
	implementation := builtins[name]
	if implementation == nil {
		return Error(BadName, "Unknown function: "+name)
	}
	args := make(arguments, len(values))
	for i, value := range values {
		args[i] = argument(value)
	}
	if options.Now == nil {
		options.Now = time.Now
	}
	return implementation(args, options.Now)
}
