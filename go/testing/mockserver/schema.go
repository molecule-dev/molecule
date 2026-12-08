package mockserver

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"unicode/utf16"
)

type FixtureSchema struct {
	Type         string             `json:"type"`
	Shape        []FixtureField     `json:"-"`
	EnumValues   []string           `json:"enumValues,omitempty"`
	DefaultValue json.RawMessage    `json:"defaultValue,omitempty"`
	InnerType    *FixtureSchema     `json:"innerType,omitempty"`
	ElementType  *FixtureSchema     `json:"elementType,omitempty"`
	Constraints  FixtureConstraints `json:"constraints"`
}

type FixtureField struct {
	Name   string
	Schema FixtureSchema
}

type FixtureConstraints struct {
	Min       *float64 `json:"min,omitempty"`
	Max       *float64 `json:"max,omitempty"`
	Positive  bool     `json:"positive,omitempty"`
	Int       bool     `json:"int,omitempty"`
	MinLength int      `json:"minLength,omitempty"`
	MaxLength *int     `json:"maxLength,omitempty"`
}

// UnmarshalJSON reads a serialized Zod schema, preserving the order of its fields.
func (s *FixtureSchema) UnmarshalJSON(data []byte) error {
	type fields FixtureSchema
	var raw struct {
		fields
		Shape json.RawMessage `json:"shape"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	if len(raw.Shape) != 0 && string(raw.Shape) != "null" {
		decoder := json.NewDecoder(bytes.NewReader(raw.Shape))
		if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
			return errors.New("mock server: schema shape must be an object")
		}
		names := make(map[string]bool)
		for decoder.More() {
			token, err := decoder.Token()
			name, ok := token.(string)
			if err != nil || !ok || names[name] {
				return errors.New("mock server: invalid or duplicate schema field")
			}
			names[name] = true
			var field FixtureSchema
			if err := decoder.Decode(&field); err != nil {
				return err
			}
			raw.fields.Shape = append(raw.fields.Shape, FixtureField{Name: name, Schema: field})
		}
	}
	*s = FixtureSchema(raw.fields)
	return nil
}

// FixtureGeneration selects a stable seed and optional field value rules.
type FixtureGeneration struct {
	Seed  *uint32
	Rules []SemanticRule
}

const maxFixtureRecords = 1000
const maxFixtureNodes = 50000
const maxFixtureDepth = 40
const maxFixtureText = 8 << 20
const maxFixtureString = 4096

type fixtureWalker struct {
	random    func() float64
	rules     []SemanticRule
	remaining int
	text      int
}

// GenerateRecords produces deterministic fixture rows with stable audit fields.
func GenerateRecords(schema *FixtureSchema, count int, appType, path string, config FixtureGeneration) ([]map[string]any, error) {
	if count < 0 || count > maxFixtureRecords {
		return nil, errors.New("mock server: fixture record count exceeds the supported range")
	}
	seed := SeedFromPath(appType, path)
	if config.Seed != nil {
		seed = *config.Seed
	}
	walker := fixtureWalker{random: SeededRandom(seed), rules: config.Rules, remaining: maxFixtureNodes, text: maxFixtureText - count*96}
	records := make([]map[string]any, 0, count)
	for index := range count {
		record := map[string]any{
			"id":         SeededUUID(walker.random),
			"created_at": SeededRecentDate(walker.random, 90).Format(fixtureISO),
			"updated_at": FixtureNow().Format(fixtureISO),
		}
		if schema != nil && schema.Type == "ZodObject" {
			if err := walker.object(record, schema.Shape, index, 0); err != nil {
				return nil, err
			}
		}
		records = append(records, record)
	}
	return records, nil
}

// WalkSchema generates a value from one schema with a caller-provided random stream.
func WalkSchema(schema FixtureSchema, field string, random func() float64, index int, rules []SemanticRule) (any, error) {
	if random == nil {
		return nil, errors.New("mock server: fixture random stream is required")
	}
	walker := fixtureWalker{random: random, rules: rules, remaining: maxFixtureNodes, text: maxFixtureText}
	return walker.value(schema, field, index, 0)
}

func (w *fixtureWalker) object(result map[string]any, fields []FixtureField, index, depth int) error {
	for _, field := range fields {
		value, err := w.value(field.Schema, field.Name, index, depth+1)
		if err != nil {
			return fmt.Errorf("mock server: fixture field %q: %w", field.Name, err)
		}
		result[field.Name] = value
	}
	return nil
}

func (w *fixtureWalker) value(schema FixtureSchema, field string, index, depth int) (any, error) {
	w.remaining--
	if w.remaining < 0 || depth > maxFixtureDepth {
		return nil, errors.New("fixture schema exceeds the supported nesting or value count")
	}
	if len(field) > maxFixtureString {
		return nil, errors.New("fixture field name exceeds the supported length")
	}
	switch schema.Type {
	case "ZodObject":
		result := make(map[string]any, len(schema.Shape))
		return result, w.object(result, schema.Shape, index, depth)
	case "ZodArray":
		return w.array(schema, field, index, depth)
	case "ZodString":
		value, _ := SemanticValue(field, w.random, index, w.rules)
		text, err := fixtureString(schema.Constraints, field, index, value)
		if err != nil {
			return nil, err
		}
		return text, w.limitText(len(text))
	case "ZodNumber":
		value, _ := SemanticValue(field, w.random, index, w.rules)
		return fixtureNumber(schema.Constraints, w.random, value)
	case "ZodBoolean":
		return w.random() > 0.5, nil
	case "ZodEnum":
		if value, ok := SeededPick(w.random, schema.EnumValues); ok {
			return value, w.limitText(len(value))
		}
		return "unknown", nil
	case "ZodDefault", "ZodLiteral":
		if len(schema.DefaultValue) != 0 {
			if err := w.limitText(len(schema.DefaultValue)); err != nil {
				return nil, err
			}
			var value any
			err := json.Unmarshal(schema.DefaultValue, &value)
			return value, err
		}
		if schema.Type == "ZodLiteral" {
			return nil, nil
		}
		fallthrough
	case "ZodOptional", "ZodNullable", "ZodUnion":
		if schema.InnerType != nil {
			return w.value(*schema.InnerType, field, index, depth+1)
		}
		return nil, nil
	case "ZodUnknown", "ZodAny":
		return nil, nil
	default:
		if value, ok := SemanticValue(field, w.random, index, w.rules); ok {
			return value, nil
		}
		return "mock-" + field, w.limitText(len("mock-") + len(field))
	}
}

func (w *fixtureWalker) limitText(size int) error {
	w.text -= size
	if w.text < 0 {
		return errors.New("fixture schema exceeded the generated text limit")
	}
	return nil
}

func (w *fixtureWalker) array(schema FixtureSchema, field string, index, depth int) ([]any, error) {
	count := 2
	limits := schema.Constraints
	if limits.Min != nil {
		if !validLimit(*limits.Min) || *limits.Min < 0 || *limits.Min > maxFixtureRecords {
			return nil, errors.New("fixture array minimum is outside the supported range")
		}
		count = int(math.Ceil(*limits.Min))
	}
	if limits.Max != nil {
		if !validLimit(*limits.Max) || *limits.Max < 0 || limits.Min != nil && float64(count) > *limits.Max {
			return nil, errors.New("fixture array bounds cannot be satisfied")
		}
		if *limits.Max < float64(count) {
			count = int(math.Floor(*limits.Max))
		}
	}
	element := FixtureSchema{Type: "ZodString"}
	if schema.ElementType != nil {
		element = *schema.ElementType
	}
	values := make([]any, 0, count)
	for offset := range count {
		value, err := w.value(element, field, index+offset, depth+1)
		if err != nil {
			return nil, err
		}
		values = append(values, value)
	}
	return values, nil
}

func fixtureString(limits FixtureConstraints, field string, index int, semantic any) (string, error) {
	if limits.MinLength < 0 || limits.MinLength > maxFixtureString || limits.MaxLength != nil && *limits.MaxLength < limits.MinLength {
		return "", errors.New("fixture string bounds cannot be satisfied")
	}
	value, ok := semantic.(string)
	if !ok {
		value = fmt.Sprintf("mock-%s-%d", field, index)
	}
	length := 0
	for offset, char := range value {
		width := utf16.RuneLen(char)
		if limits.MaxLength != nil && length+width > *limits.MaxLength {
			value = value[:offset]
			break
		}
		length += width
	}
	if length < limits.MinLength {
		value += strings.Repeat("x", limits.MinLength-length)
	}
	return value, nil
}

func validLimit(number float64) bool { return !math.IsNaN(number) && !math.IsInf(number, 0) }

func fixtureNumber(limits FixtureConstraints, random func() float64, semantic any) (float64, error) {
	minimum, maximum := 0.0, 1000.0
	if limits.Min != nil {
		minimum = *limits.Min
		maximum = max(maximum, minimum)
	}
	if limits.Max != nil {
		maximum = *limits.Max
		if limits.Min == nil {
			minimum = min(minimum, maximum)
		}
	}
	if limits.Positive && minimum <= 0 {
		minimum = 1
		if !limits.Int && maximum > 0 && maximum < 1 {
			minimum = math.SmallestNonzeroFloat64
		}
	}
	if limits.Int {
		minimum, maximum = math.Ceil(minimum), math.Floor(maximum)
	}
	if !validLimit(minimum) || !validLimit(maximum) || minimum > maximum {
		return 0, errors.New("fixture number bounds cannot be satisfied")
	}
	value, generated := 0.0, false
	switch number := semantic.(type) {
	case int:
		value = float64(number)
	case float64:
		value = number
	default:
		generated = true
		value = random()*(maximum-minimum) + minimum
	}
	if !validLimit(value) {
		return 0, errors.New("fixture number is outside the supported range")
	}
	if limits.Int {
		value = math.Floor(value)
	} else if generated && math.Abs(value) < math.MaxFloat64/100 {
		value = math.Floor(value*100+0.5) / 100
	}
	if limits.Min != nil || limits.Positive || generated {
		value = max(minimum, value)
	}
	if limits.Max != nil || generated {
		value = min(maximum, value)
	}
	return value, nil
}
