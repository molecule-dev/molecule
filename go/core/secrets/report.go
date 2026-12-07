package secrets

import (
	"context"
	"regexp"
	"strings"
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
	values, err := s.GetMany(ctx, keysOf(definitions))
	if err != nil {
		return Report{}, err
	}
	report := Report{Entries: make([]Entry, 0, len(definitions)), MissingRequired: []Entry{}, MissingOptional: []Entry{}}
	for _, d := range definitions {
		entry := Entry{Key: d.Key, Description: d.Description, HelpURL: d.HelpURL, Required: d.required()}
		switch {
		case values[d.Key] != "":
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

type ConfigError struct{ message string }

func (e *ConfigError) Error() string    { return e.message }
func (e *ConfigError) StatusCode() int  { return 503 }
func (e *ConfigError) ErrorKey() string { return "config.notConfigured" }

func (s *Service) NotConfigured(key, capability string) error {
	if !ValidKey(key) {
		return ErrInvalidName
	}
	message := key + " is not set"
	if capability != "" {
		message += " — " + capability + " is disabled"
	}
	parts := []string{message + "."}
	if definitions := s.Definitions([]string{key}); len(definitions) > 0 {
		d := definitions[0]
		if d.Description != "" {
			parts = append(parts, d.Description)
		}
		if d.HelpURL != "" {
			parts = append(parts, "Get it at "+d.HelpURL+" and add it to api/.env.")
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
