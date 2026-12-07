// Package featureflags defines the feature flag bond and targeting semantics.
package featureflags

import (
	"context"
	"errors"
	"reflect"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/internal/attribute"
)

// Category identifies the application-scoped feature flag provider.
const Category = "feature-flags"

// ErrNotFound reports deletion of an unknown flag.
var ErrNotFound = errors.New("featureflags: flag not found")

// Operator compares an attribute with a rule value.
type Operator string

const (
	Equal    Operator = "eq"
	NotEqual Operator = "neq"
	In       Operator = "in"
	NotIn    Operator = "notIn"
	Greater  Operator = "gt"
	Less     Operator = "lt"
)

type Rule struct {
	Attribute string   `json:"attribute"`
	Operator  Operator `json:"operator"`
	Value     any      `json:"value"`
}

type Context struct {
	UserID     string
	Attributes map[string]any
}

type Definition struct {
	Name        string   `json:"name"`
	Enabled     bool     `json:"enabled"`
	Description *string  `json:"description,omitempty"`
	Rules       []Rule   `json:"rules,omitempty"`
	Percentage  *float64 `json:"percentage,omitempty"`
}

type Flag struct {
	Definition
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// Provider persists feature flags and evaluates rules using a shared contract.
type Provider interface {
	IsEnabled(context.Context, string, *Context) (bool, error)
	GetFlag(context.Context, string) (*Flag, error)
	SetFlag(context.Context, Definition) (Flag, error)
	GetAllFlags(context.Context) ([]Flag, error)
	DeleteFlag(context.Context, string) error
	EvaluateForUser(context.Context, string, []string) (map[string]bool, error)
}

// Evaluate applies the global switch, conjunctive targeting and the rollout
// bucket. With nil context only the global switch is evaluated, as in the
// TypeScript bond. Pass a Context when evaluating a particular request.
func Evaluate(flag Definition, context *Context) bool {
	if !flag.Enabled {
		return false
	}
	if context == nil {
		return true
	}
	for _, rule := range flag.Rules {
		if !matches(rule, context.Attributes) {
			return false
		}
	}
	if flag.Percentage == nil || context.UserID == "" {
		return true
	}
	var hash int32
	for _, unit := range utf16.Encode([]rune(context.UserID + ":" + flag.Name)) {
		hash = hash*31 + int32(unit)
	}
	bucket := int64(hash)
	if bucket < 0 {
		bucket = -bucket
	}
	return float64(bucket%100) < *flag.Percentage
}

func matches(rule Rule, attributes map[string]any) bool {
	actual, present := attributes[rule.Attribute]
	switch rule.Operator {
	case Equal:
		return present && attribute.Equal(actual, rule.Value)
	case NotEqual:
		return !present || !attribute.Equal(actual, rule.Value)
	case In, NotIn:
		values := reflect.ValueOf(rule.Value)
		if values.Kind() != reflect.Array && values.Kind() != reflect.Slice {
			return false
		}
		for i := range values.Len() {
			if present && attribute.Equal(actual, values.Index(i).Interface()) {
				return rule.Operator == In
			}
		}
		return rule.Operator == NotIn
	case Greater, Less:
		left, leftNumber := attribute.Number(actual)
		right, rightNumber := attribute.Number(rule.Value)
		return leftNumber && rightNumber && (rule.Operator == Greater && left > right || rule.Operator == Less && left < right)
	default:
		return false
	}
}
