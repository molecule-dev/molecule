// Package config defines configuration access and schema validation.
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

// Category is the configuration provider bond category.
const Category = "config"

// Provider supplies raw configuration values.
type Provider interface {
	Lookup(string) (string, bool)
}

// Mutable supplies optional provider-local runtime overrides.
type Mutable interface {
	Provider
	Set(key, value string) error
}

// Snapshot supplies optional scoped enumeration of configuration keys.
type Snapshot interface {
	Provider
	All() map[string]string
}

// Validator supplies provider-specific schema validation.
type Validator interface {
	Provider
	Validate([]Rule) Validation
}

// Rule declares a configuration value's expected shape.
type Rule struct {
	Key      string
	Required bool
	Type     Type
	Pattern  *regexp.Regexp
	Minimum  *float64
	Maximum  *float64
	Allowed  []string
}

// Type names a configuration value type.
type Type string

const (
	String  Type = "string"
	Number  Type = "number"
	Boolean Type = "boolean"
	JSON    Type = "json"
)

// Issue holds a translation key and affected configuration key. Values are
// excluded even when the schema does not declare them to be sensitive.
type Issue struct {
	Key     string `json:"key"`
	Message string `json:"message"`
}

// Validation describes all configuration issues at once.
type Validation struct {
	Valid    bool    `json:"valid"`
	Errors   []Issue `json:"errors"`
	Warnings []Issue `json:"warnings"`
}

var (
	// ErrInvalidKey reports an empty or malformed configuration key.
	ErrInvalidKey            = errors.New("config: invalid configuration key")
	ErrUnbonded              = errors.New("config provider is not configured")
	ErrValidationUnsupported = errors.New("current configuration provider does not support validation")
)

// SetProvider installs the app's default configuration provider.
func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

// GetProvider resolves the app's default configuration provider.
func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

// ValidateProvider applies the bonded provider's schema checks.
func ValidateProvider(registry *bond.Registry, rules []Rule) (Validation, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Validation{}, err
	}
	if validator, ok := provider.(Validator); ok {
		return validator.Validate(rules), nil
	}
	return Validation{}, ErrValidationUnsupported
}

// Get resolves a value or its explicit fallback.
func Get(provider Provider, key, fallback string) string {
	if value, ok := provider.Lookup(key); ok {
		return value
	}
	return fallback
}

// Required returns an error naming a missing binding.
func Required(provider Provider, key string) (string, error) {
	if value, ok := provider.Lookup(key); ok {
		return value, nil
	}
	return "", fmt.Errorf("config: required binding %q is missing", key)
}

// GetNumber reads a finite number or returns the caller's fallback.
func GetNumber(provider Provider, key string, fallback float64) float64 {
	value, ok := provider.Lookup(key)
	if !ok {
		return fallback
	}
	if number, ok := numberValue(value); ok {
		return number
	}
	return fallback
}

// GetBoolean recognizes true, 1, and yes as true, case-insensitively.
func GetBoolean(provider Provider, key string, fallback bool) bool {
	value, ok := provider.Lookup(key)
	if !ok {
		return fallback
	}
	return slices.Contains([]string{"true", "1", "yes"}, strings.ToLower(value))
}

// GetJSON decodes a typed configuration value or returns the explicit fallback.
func GetJSON[T any](provider Provider, key string, fallback T) T {
	value, ok := provider.Lookup(key)
	if !ok {
		return fallback
	}
	var decoded T
	if err := json.Unmarshal([]byte(value), &decoded); err != nil {
		return fallback
	}
	return decoded
}

// Has reports whether a configuration binding exists, including empty values.
func Has(provider Provider, key string) bool {
	_, ok := provider.Lookup(key)
	return ok
}

// Validate checks all rules without printing input values.
func Validate(provider Provider, rules []Rule) Validation {
	issues := make([]Issue, 0)
	for _, rule := range rules {
		issues = append(issues, validate(provider, rule)...)
	}
	return Validation{Valid: len(issues) == 0, Errors: issues, Warnings: []Issue{}}
}

func validate(provider Provider, rule Rule) []Issue {
	var issues []Issue
	add := func(message string) {
		issues = append(issues, Issue{Key: rule.Key, Message: "config.error." + message})
	}
	value, exists := provider.Lookup(rule.Key)
	if !exists {
		if rule.Required {
			add("required")
		}
		return issues
	}
	switch rule.Type {
	case "", String:
	case Number:
		number, ok := numberValue(value)
		if !ok {
			add("mustBeNumber")
		} else {
			if rule.Minimum != nil && number < *rule.Minimum {
				add("minValue")
			}
			if rule.Maximum != nil && number > *rule.Maximum {
				add("maxValue")
			}
		}
	case Boolean:
		if !slices.Contains([]string{"true", "false", "1", "0"}, strings.ToLower(value)) {
			add("mustBeBoolean")
		}
	case JSON:
		if !json.Valid([]byte(value)) {
			add("mustBeJson")
		}
	default:
		add("invalidType")
	}
	if rule.Pattern != nil && !rule.Pattern.MatchString(value) {
		add("patternMismatch")
	}
	if rule.Allowed != nil && !slices.Contains(rule.Allowed, value) {
		add("invalidEnum")
	}
	return issues
}

func numberValue(value string) (float64, bool) {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0, true
	}
	var number float64
	var err error
	if len(value) > 2 && value[0] == '0' && strings.ContainsRune("xXoObB", rune(value[1])) {
		var parsed uint64
		parsed, err = strconv.ParseUint(value, 0, 64)
		number = float64(parsed)
	} else {
		number, err = strconv.ParseFloat(value, 64)
	}
	return number, err == nil && !math.IsNaN(number) && !math.IsInf(number, 0) && !strings.Contains(value, "_")
}
