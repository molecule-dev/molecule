package secrets

import (
	"context"
	"errors"
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/core/logger"
)

type Validation struct {
	Key   string `json:"key"`
	Valid bool   `json:"valid"`
	Value string `json:"value,omitempty"`
	Error string `json:"error,omitempty"`
}

type Entry struct {
	Key         string `json:"key"`
	Status      string `json:"status"`
	Required    bool   `json:"required"`
	Description string `json:"description,omitempty"`
	HelpURL     string `json:"helpUrl,omitempty"`
}

type Report struct {
	OK              bool    `json:"ok"`
	Entries         []Entry `json:"entries"`
	MissingRequired []Entry `json:"missingRequired"`
	MissingOptional []Entry `json:"missingOptional"`
}

func (s *Service) Validate(ctx context.Context, definitions []Definition) ([]Validation, error) {
	values, err := s.GetMany(ctx, keysOf(definitions))
	if err != nil {
		return nil, err
	}
	result := make([]Validation, 0, len(definitions))
	for _, d := range definitions {
		value := values[d.Key]
		entry := Validation{Key: d.Key, Valid: true}
		if value != "" {
			entry.Value = "***"
			if d.Pattern != "" {
				matches, err := regexp.MatchString(d.Pattern, value)
				if err != nil || !matches {
					entry.Error = "Secret does not match expected pattern"
				}
			}
		} else if d.required() {
			entry.Error = "Required secret is not set"
		}
		entry.Valid = entry.Error == ""
		result = append(result, entry)
	}
	return result, nil
}

func (s *Service) IsConfigured(ctx context.Context, definitions []Definition) (bool, error) {
	validation, err := s.Validate(ctx, definitions)
	if err != nil {
		return false, err
	}
	for _, entry := range validation {
		if !entry.Valid {
			return false, nil
		}
	}
	return true, nil
}

func (s *Service) Report(ctx context.Context, keys []string) (Report, error) {
	definitions := s.Definitions(keys)
	keys = keysOf(definitions)
	values, err := s.GetMany(ctx, keys)
	if ctx.Err() != nil {
		return Report{}, ctx.Err()
	}
	if errors.Is(err, ErrDenied) {
		return Report{}, ErrDenied
	}
	environment := Environment(keys)
	report := Report{Entries: make([]Entry, 0, len(definitions)), MissingRequired: []Entry{}, MissingOptional: []Entry{}}
	for _, d := range definitions {
		entry := Entry{Key: d.Key, Description: d.Description, HelpURL: d.HelpURL, Required: d.required()}
		value, found := values[d.Key]
		if !found || err != nil {
			value = environment[d.Key]
		}
		switch {
		case value != "":
			entry.Status = "set"
		case d.Default != nil:
			entry.Status = "default"
		case entry.Required:
			entry.Status = "missing"
			report.MissingRequired = append(report.MissingRequired, entry)
		default:
			entry.Status = "missing"
			report.MissingOptional = append(report.MissingOptional, entry)
		}
		report.Entries = append(report.Entries, entry)
	}
	report.OK = len(report.MissingRequired) == 0
	return report, nil
}

// LogReport publishes configuration diagnostics without including credential values.
func (s *Service) LogReport(ctx context.Context, report Report) (result Report) {
	result = report
	sink := logger.NewProxy(s.bonds, nil)
	defer func() { _ = recover() }()
	for _, entry := range report.MissingRequired {
		sink.Log(ctx, logger.Warn, "Required service configuration is missing",
			logger.Field{Key: "key", Value: entry.Key}, logger.Field{Key: "description", Value: entry.Description}, logger.Field{Key: "helpUrl", Value: entry.HelpURL})
	}
	if len(report.MissingOptional) > 0 {
		keys := make([]string, 0, len(report.MissingOptional))
		for _, entry := range report.MissingOptional {
			keys = append(keys, entry.Key)
		}
		sink.Log(ctx, logger.Info, "Optional service configuration is missing", logger.Field{Key: "keys", Value: keys})
	}
	sink.Log(ctx, logger.Info, "Service configuration checked",
		logger.Field{Key: "configured", Value: len(report.Entries) - len(report.MissingRequired) - len(report.MissingOptional)},
		logger.Field{Key: "total", Value: len(report.Entries)}, logger.Field{Key: "missingRequired", Value: len(report.MissingRequired)})
	return report
}

type ConfigError struct{ message string }

func (e *ConfigError) Error() string    { return e.message }
func (e *ConfigError) StatusCode() int  { return 503 }
func (e *ConfigError) ErrorKey() string { return "config.notConfigured" }

// NotConfigured reports a missing binding. A nil service supplies the same
// status and key when no setup definitions were registered.
func (s *Service) NotConfigured(key, capability string) error {
	if !ValidKey(key) {
		return ErrInvalidName
	}
	message := key + " is not set"
	if capability != "" {
		message += " — " + capability + " is disabled"
	}
	parts := []string{message + "."}
	if s != nil {
		for _, d := range s.Definitions([]string{key}) {
			if d.Description != "" {
				parts = append(parts, d.Description)
			}
			if d.HelpURL != "" {
				parts = append(parts, "Get it at "+d.HelpURL+" and add it to api/.env.")
			}
		}
	}
	return &ConfigError{message: strings.Join(parts, " ")}
}

func keysOf(definitions []Definition) []string {
	keys := make([]string, len(definitions))
	for i, definition := range definitions {
		keys[i] = definition.Key
	}
	return keys
}
