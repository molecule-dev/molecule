package user

import (
	"encoding/json"
	"net/mail"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/wiretext"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// DefaultResourceName is the default display name of the user resource.
const DefaultResourceName = "User"

// ResourceOptions configures optional constraints on a user Resource definition.
type ResourceOptions struct {
	Name         string
	TableName    string
	OAuthServers []string
	PlanKeys     []string
}

// Resource defines the user resource metadata and validation schema.
type Resource struct {
	Name         string
	TableName    string
	OAuthServers []string
	PlanKeys     []string
	Validate     func(database.Record) (database.Record, []validation.Issue)
}

// CreateResource returns a user resource definition with default name "User",
// table "users", and a schema validator reflecting any optional OAuthServers
// and PlanKeys constraints.
func CreateResource(options ...ResourceOptions) Resource {
	var opts ResourceOptions
	if len(options) > 0 {
		opts = options[0]
	}
	name := opts.Name
	if name == "" {
		name = DefaultResourceName
	}
	tableName := opts.TableName
	if tableName == "" {
		tableName = Table
	}
	oauthServers := slices.Clone(opts.OAuthServers)
	planKeys := slices.Clone(opts.PlanKeys)
	return Resource{
		Name:         name,
		TableName:    tableName,
		OAuthServers: oauthServers,
		PlanKeys:     planKeys,
		Validate: func(input database.Record) (database.Record, []validation.Issue) {
			return validateUserRecord(input, oauthServers, planKeys)
		},
	}
}

// DefaultResource returns the default unconstrained user resource definition.
func DefaultResource() Resource { return CreateResource() }

// ProvisionConfig converts this resource definition into a ProvisionConfig.
func (r Resource) ProvisionConfig(clock func() time.Time) ProvisionConfig {
	table := r.TableName
	if table == "" {
		table = Table
	}
	return ProvisionConfig{
		Table:        table,
		Clock:        clock,
		OAuthServers: slices.Clone(r.OAuthServers),
		PlanKeys:     slices.Clone(r.PlanKeys),
		Validate:     r.Validate,
	}
}

var userUTCTimestamp = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$`)

func validUserBaseID(value string) bool {
	const maximumID = "ffffffff-ffff-ffff-ffff-ffffffffffff"
	return validation.IsRFC9562UUID(value) && (value == maximumID || !strings.EqualFold(value, maximumID))
}

func validUserUTCStamp(value string) bool {
	if !userUTCTimestamp.MatchString(value) {
		return false
	}
	_, err := time.Parse(time.RFC3339Nano, value)
	return err == nil
}

func validateUserRecord(input database.Record, oauthServers, planKeys []string) (database.Record, []validation.Issue) {
	if input == nil {
		return nil, []validation.Issue{{Field: "", Code: "invalid_type", Message: "Invalid input: expected object, received null"}}
	}
	var issues []validation.Issue
	out := make(database.Record, len(input))
	for _, field := range []struct {
		name        string
		valid       func(string) bool
		formatError string
	}{
		{"id", validUserBaseID, "Invalid UUID"},
		{"createdAt", validUserUTCStamp, "Invalid ISO datetime"},
		{"updatedAt", validUserUTCStamp, "Invalid ISO datetime"},
	} {
		raw, present := input[field.name]
		text, isString := raw.(string)
		if !isString {
			kind := "undefined"
			if present {
				encoded, err := json.Marshal(raw)
				kind = validation.JSONType(encoded)
				if err != nil || kind == "string" {
					kind = "object"
				}
			}
			issues = append(issues, validation.Issue{Field: field.name, Code: "invalid_type", Message: "Invalid input: expected string, received " + kind})
			continue
		}
		if !field.valid(text) {
			issues = append(issues, validation.Issue{Field: field.name, Code: "invalid_format", Message: field.formatError})
			continue
		}
		out[field.name] = text
	}

	validateOptionalString := func(field string, nullable bool, maxUnits int) {
		raw, exists := input[field]
		if !exists {
			return
		}
		if raw == nil {
			if nullable {
				out[field] = nil
				return
			}
			issues = append(issues, validation.Issue{Field: field, Code: "invalid_type", Message: "Invalid input: expected string, received null"})
			return
		}
		text, ok := raw.(string)
		if !ok {
			issues = append(issues, validation.Issue{Field: field, Code: "invalid_type", Message: "Invalid input: expected string"})
			return
		}
		if maxUnits > 0 {
			if _, truncated := wiretext.Prefix(text, maxUnits); truncated {
				issues = append(issues, validation.Issue{Field: field, Code: "too_big", Message: "String exceeds maximum length"})
				return
			}
		}
		out[field] = text
	}

	validateOptionalBool := func(field string) {
		raw, exists := input[field]
		if !exists {
			return
		}
		val, ok := raw.(bool)
		if !ok {
			issues = append(issues, validation.Issue{Field: field, Code: "invalid_type", Message: "Invalid input: expected boolean"})
			return
		}
		out[field] = val
	}

	validateOptionalString("username", false, 0)
	validateOptionalString("name", false, 0)

	if raw, exists := input["email"]; exists {
		if raw == nil {
			out["email"] = nil
		} else if text, ok := raw.(string); !ok {
			issues = append(issues, validation.Issue{Field: "email", Code: "invalid_type", Message: "Invalid input: expected string"})
		} else {
			addr, err := mail.ParseAddress(text)
			if err != nil || addr.Address != text || !validation.IsEmail(text, false) {
				issues = append(issues, validation.Issue{Field: "email", Code: "invalid_format", Message: "Invalid email address"})
			} else {
				out["email"] = text
			}
		}
	}

	validateOptionalBool("emailVerified")
	validateOptionalString("avatar", true, MaxAvatarLength)
	validateOptionalString("bio", true, MaxBioLength)
	validateOptionalBool("twoFactorEnabled")

	if raw, exists := input["oauthServer"]; exists {
		text, ok := raw.(string)
		if !ok {
			issues = append(issues, validation.Issue{Field: "oauthServer", Code: "invalid_type", Message: "Invalid input: expected string"})
		} else if len(oauthServers) > 0 && !slices.Contains(oauthServers, text) {
			issues = append(issues, validation.Issue{Field: "oauthServer", Code: "invalid_value", Message: "Invalid OAuth server"})
		} else {
			out["oauthServer"] = text
		}
	}

	validateOptionalString("oauthId", false, 0)

	if raw, exists := input["oauthData"]; exists {
		switch data := raw.(type) {
		case map[string]any:
			out["oauthData"] = data
		case database.Record:
			out["oauthData"] = map[string]any(data)
		case string:
			var parsed map[string]any
			if err := json.Unmarshal([]byte(data), &parsed); err != nil || parsed == nil {
				issues = append(issues, validation.Issue{Field: "oauthData", Code: "invalid_type", Message: "Invalid input: expected record"})
			} else {
				out["oauthData"] = data
			}
		default:
			issues = append(issues, validation.Issue{Field: "oauthData", Code: "invalid_type", Message: "Invalid input: expected record"})
		}
	}

	if raw, exists := input["planKey"]; exists {
		text, ok := raw.(string)
		if !ok {
			issues = append(issues, validation.Issue{Field: "planKey", Code: "invalid_type", Message: "Invalid input: expected string"})
		} else if len(planKeys) > 0 && !slices.Contains(planKeys, text) {
			issues = append(issues, validation.Issue{Field: "planKey", Code: "invalid_value", Message: "Invalid plan key"})
		} else {
			out["planKey"] = text
		}
	}

	if raw, exists := input["planExpiresAt"]; exists {
		switch ts := raw.(type) {
		case string:
			if _, err := time.Parse(time.RFC3339Nano, ts); err != nil {
				issues = append(issues, validation.Issue{Field: "planExpiresAt", Code: "invalid_format", Message: "Invalid ISO datetime"})
			} else {
				out["planExpiresAt"] = ts
			}
		case time.Time:
			out["planExpiresAt"] = ts.UTC().Format(time.RFC3339Nano)
		default:
			issues = append(issues, validation.Issue{Field: "planExpiresAt", Code: "invalid_type", Message: "Invalid input: expected ISO datetime string"})
		}
	}

	validateOptionalBool("planAutoRenews")

	if len(issues) > 0 {
		return nil, issues
	}
	return out, nil
}
