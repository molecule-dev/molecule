package workflowengine

import (
	"encoding/json"
	"math"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type ConditionEvaluator func(string, map[string]any) bool

type token struct {
	kind, value string
}

type missing struct{}

var undefined = missing{}

// SafeEvaluateCondition interprets the portable condition grammar without running code.
// Malformed, oversized, or false expressions all stop the workflow.
func SafeEvaluateCondition(expression string, values map[string]any) bool {
	if expression == "" || len(expression) > 4096 {
		return false
	}
	tokens, ok := lex(expression)
	if !ok || len(tokens) > 512 {
		return false
	}
	parse := parser{tokens: tokens, values: values, valid: true}
	value := parse.binary(1, 0)
	return parse.valid && parse.position == len(parse.tokens) && truthy(value)
}

func lex(input string) ([]token, bool) {
	var output []token
	for index := 0; index < len(input); {
		char := input[index]
		switch {
		case strings.ContainsRune(" \t\n\r", rune(char)):
			index++
		case char == '"' || char == '\'':
			var text strings.Builder
			index++
			for index < len(input) && input[index] != char {
				current := input[index]
				index++
				if current == '\\' && index < len(input) {
					current = input[index]
					index++
					switch current {
					case 'n':
						current = '\n'
					case 't':
						current = '\t'
					case 'r':
						current = '\r'
					}
				}
				text.WriteByte(current)
			}
			if index >= len(input) {
				return nil, false
			}
			index++
			output = append(output, token{"string", text.String()})
		case digit(char):
			start := index
			for index < len(input) && (digit(input[index]) || input[index] == '.') {
				index++
			}
			output = append(output, token{"number", input[start:index]})
		case nameChar(char):
			start := index
			for index < len(input) && (nameChar(input[index]) || digit(input[index])) {
				index++
			}
			output = append(output, token{"name", input[start:index]})
		default:
			operator := ""
			for _, candidate := range []string{"===", "!==", "==", "!=", "<=", ">=", "&&", "||"} {
				if strings.HasPrefix(input[index:], candidate) {
					operator = candidate
					break
				}
			}
			if operator == "" && strings.ContainsRune("<>!().[]$-", rune(char)) {
				operator = string(char)
			}
			if operator == "" {
				return nil, false
			}
			output = append(output, token{"operator", operator})
			index += len(operator)
		}
	}
	return output, true
}

func digit(char byte) bool { return char >= '0' && char <= '9' }
func nameChar(char byte) bool {
	return char == '_' || char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z'
}

type parser struct {
	tokens   []token
	values   map[string]any
	position int
	valid    bool
}

func (p *parser) peek() token {
	if p.position >= len(p.tokens) {
		return token{}
	}
	return p.tokens[p.position]
}

func (p *parser) consume(operator string) bool {
	if next := p.peek(); next.kind != "operator" || next.value != operator {
		return false
	}
	p.position++
	return true
}

var binding = map[string]int{"||": 1, "&&": 2, "===": 3, "!==": 3, "==": 3, "!=": 3, "<": 4, ">": 4, "<=": 4, ">=": 4}

func (p *parser) binary(minimum, depth int) any {
	if depth > 64 {
		p.valid = false
		return undefined
	}
	left := p.primary(depth)
	for p.valid {
		operator := p.peek()
		precedence := binding[operator.value]
		if operator.kind != "operator" || precedence < minimum {
			break
		}
		p.position++
		left = calculate(operator.value, left, p.binary(precedence+1, depth+1))
	}
	return left
}

func (p *parser) primary(depth int) any {
	if depth > 64 {
		p.valid = false
		return undefined
	}
	switch {
	case p.consume("!"):
		return !truthy(p.primary(depth + 1))
	case p.consume("-"):
		return -asNumber(p.primary(depth + 1))
	case p.consume("("):
		value := p.binary(1, depth+1)
		p.valid = p.consume(")") && p.valid
		return value
	case p.consume("$"):
		return p.path(depth)
	}
	value := p.peek()
	p.position++
	switch value.kind {
	case "string":
		return value.value
	case "number":
		number, err := strconv.ParseFloat(value.value, 64)
		if err == nil {
			return number
		}
	case "name":
		switch value.value {
		case "true":
			return true
		case "false":
			return false
		case "null":
			return nil
		case "undefined":
			return undefined
		}
	}
	p.valid = false
	return undefined
}

func (p *parser) path(depth int) any {
	var current any = p.values
	for p.valid {
		switch {
		case p.consume("."):
			key := p.peek()
			if key.kind != "name" {
				p.valid = false
				return undefined
			}
			p.position++
			current = member(current, key.value)
		case p.consume("["):
			key := p.binary(1, depth+1)
			p.valid = p.consume("]") && p.valid
			current = member(current, asString(key))
		default:
			return current
		}
	}
	return undefined
}

func allowedKey(key string) bool {
	return key != "" && key != "__proto__" && key != "constructor" && key != "prototype"
}

func member(container any, key string) any {
	if key != "" && !allowedKey(key) {
		return undefined
	}
	switch data := container.(type) {
	case map[string]any:
		if v, ok := data[key]; ok {
			return v
		}
	case []any:
		if key == "length" {
			return len(data)
		}
		if index, err := strconv.Atoi(key); err == nil && index >= 0 && index < len(data) && strconv.Itoa(index) == key {
			return data[index]
		}
	case string:
		units := utf16.Encode([]rune(data))
		if key == "length" {
			return len(units)
		}
		if index, err := strconv.Atoi(key); err == nil && index >= 0 && index < len(units) && strconv.Itoa(index) == key {
			return string(rune(units[index]))
		}
	}
	return undefined
}

func number(value any) (float64, bool) {
	switch v := value.(type) {
	case json.Number:
		result, err := v.Float64()
		return result, err == nil
	case nil, missing:
		return 0, false
	}
	v := reflect.ValueOf(value)
	switch v.Kind() {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return float64(v.Int()), true
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return float64(v.Uint()), true
	case reflect.Float32, reflect.Float64:
		return v.Float(), true
	}
	return 0, false
}

func truthy(value any) bool {
	if n, ok := number(value); ok {
		return n != 0 && !math.IsNaN(n)
	}
	switch v := value.(type) {
	case nil, missing:
		return false
	case bool:
		return v
	case string:
		return v != ""
	default:
		return true
	}
}

func asNumber(value any) float64 {
	if n, ok := number(value); ok {
		return n
	}
	switch v := value.(type) {
	case nil:
		return 0
	case bool:
		if v {
			return 1
		}
		return 0
	case []any:
		return asNumber(asString(v))
	case string:
		return validation.QueryNumber(v)
	}
	return math.NaN()
}

func asString(value any) string { return textValue(value, 0) }

func comparisonValue(value any) any {
	switch value.(type) {
	case map[string]any, []any:
		return asString(value)
	default:
		return value
	}
}

func textValue(value any, depth int) string {
	if depth > 64 {
		return ""
	}
	if n, ok := number(value); ok {
		magnitude := math.Abs(n)
		switch {
		case n == 0:
			return "0"
		case math.IsInf(n, 1):
			return "Infinity"
		case math.IsInf(n, -1):
			return "-Infinity"
		case magnitude < 1e-6 || magnitude >= 1e21:
			return strings.Replace(strconv.FormatFloat(n, 'e', -1, 64), "e-0", "e-", 1)
		default:
			return strconv.FormatFloat(n, 'f', -1, 64)
		}
	}
	switch v := value.(type) {
	case nil:
		return "null"
	case missing:
		return "undefined"
	case bool:
		return strconv.FormatBool(v)
	case string:
		return v
	case []any:
		parts := make([]string, len(v))
		for i, item := range v {
			if item != nil && item != undefined {
				parts[i] = textValue(item, depth+1)
			}
		}
		return strings.Join(parts, ",")
	default:
		return "[object Object]"
	}
}

func scalarEqual(left, right any, strict bool) bool {
	switch l := left.(type) {
	case missing:
		_, absent := right.(missing)
		return absent || !strict && right == nil
	case nil:
		_, absent := right.(missing)
		return right == nil || !strict && absent
	case string:
		if r, ok := right.(string); ok {
			return l == r
		}
	case bool:
		if r, ok := right.(bool); ok {
			return l == r
		}
	}
	if a, ok := number(left); ok {
		if b, ok := number(right); ok {
			return a == b
		}
	}
	a, b := reflect.ValueOf(left), reflect.ValueOf(right)
	if a.Kind() == reflect.Map && b.Kind() == reflect.Map {
		return !a.IsNil() && !b.IsNil() && a.Pointer() == b.Pointer()
	}
	if a.Kind() == reflect.Slice && b.Kind() == reflect.Slice {
		return !a.IsNil() && !b.IsNil() && a.Len() != 0 && a.Len() == b.Len() && a.Pointer() == b.Pointer()
	}
	if a.Kind() == reflect.Map && b.Kind() == reflect.Slice || a.Kind() == reflect.Slice && b.Kind() == reflect.Map {
		return false
	}
	if right == nil || right == undefined || strict {
		return false
	}
	left, right = comparisonValue(left), comparisonValue(right)
	if a, ok := left.(string); ok {
		if b, ok := right.(string); ok {
			return a == b
		}
	}
	return asNumber(left) == asNumber(right)
}

func calculate(operator string, left, right any) any {
	switch operator {
	case "||":
		if truthy(left) {
			return left
		}
		return right
	case "&&":
		if truthy(left) {
			return right
		}
		return left
	case "==", "===":
		return scalarEqual(left, right, operator == "===")
	case "!=", "!==":
		return !scalarEqual(left, right, operator == "!==")
	}
	left, right = comparisonValue(left), comparisonValue(right)
	if a, ok := left.(string); ok {
		if b, ok := right.(string); ok {
			order := slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
			return compare(operator, order, 0)
		}
	}
	return compare(operator, asNumber(left), asNumber(right))
}

func compare[T int | float64](operator string, left, right T) bool {
	switch operator {
	case "<":
		return left < right
	case ">":
		return left > right
	case "<=":
		return left <= right
	case ">=":
		return left >= right
	default:
		return false
	}
}
