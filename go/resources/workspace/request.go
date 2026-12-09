package workspace

import (
	"encoding/json"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// InviteInput contains the alternate-cased address and role supplied by a caller.
type InviteInput struct {
	Email string
	Role  Role
}

// DecodeCreate validates a workspace creation request.
func DecodeCreate(raw json.RawMessage) (Input, []validation.Issue) {
	return decodeWorkspace(raw, true)
}

// DecodeUpdate validates a workspace update request.
func DecodeUpdate(raw json.RawMessage) (Input, []validation.Issue) {
	return decodeWorkspace(raw, false)
}

func decodeWorkspace(raw json.RawMessage, requireName bool) (Input, []validation.Issue) {
	fields, issues := requestFields(raw)
	if len(issues) != 0 {
		return Input{}, issues
	}
	var input Input
	if name := fields["name"]; requireName || name != nil {
		input.Name, issues = validation.StringField(name, "name", 1, 255)
	}
	if slug := fields["slug"]; slug != nil {
		value, problems := validation.StringField(slug, "slug", 1, 255)
		input.Slug = value
		issues = append(issues, problems...)
		if value != nil && !workspaceSlug.MatchString(*value) {
			issues = append(issues, validation.Issue{Field: "slug", Code: "invalid_format", Message: `Invalid string: must match pattern /^[a-z0-9-]+$/`})
		}
	}
	return input, issues
}

// DecodeInvite validates invitation input and supplies the default member role.
func DecodeInvite(raw json.RawMessage) (InviteInput, []validation.Issue) {
	fields, issues := requestFields(raw)
	if len(issues) != 0 {
		return InviteInput{}, issues
	}
	address, addressIssues := validation.StringField(fields["email"], "email", 0, 255)
	input := InviteInput{Role: Member}
	if address != nil {
		input.Email = *address
		if !workspaceEmail.MatchString(*address) {
			issues = append(issues, validation.Issue{Field: "email", Code: "invalid_format", Message: "Invalid email address"})
		}
	}
	issues = append(issues, addressIssues...)
	if role := fields["role"]; role != nil {
		var roleIssues []validation.Issue
		input.Role, roleIssues = inputRole(role)
		issues = append(issues, roleIssues...)
	}
	return input, issues
}

// DecodeAccept validates the opaque token in an invite acceptance request.
func DecodeAccept(raw json.RawMessage) (string, []validation.Issue) {
	fields, issues := requestFields(raw)
	if len(issues) != 0 {
		return "", issues
	}
	value, issues := validation.StringField(fields["token"], "token", 1, 128)
	if value == nil {
		return "", issues
	}
	return *value, issues
}

// DecodeRole validates an explicit workspace role update.
func DecodeRole(raw json.RawMessage) (Role, []validation.Issue) {
	fields, issues := requestFields(raw)
	if len(issues) != 0 {
		return "", issues
	}
	return inputRole(fields["role"])
}

func inputRole(raw json.RawMessage) (Role, []validation.Issue) {
	var role Role
	if json.Unmarshal(raw, &role) != nil || !ValidRole(role) {
		return "", []validation.Issue{{Field: "role", Code: "invalid_value", Message: `Invalid option: expected one of "member"|"admin"|"owner"`}}
	}
	return role, nil
}

func requestFields(raw json.RawMessage) (map[string]json.RawMessage, []validation.Issue) {
	var fields map[string]json.RawMessage
	if kind := validation.JSONType(raw); kind != "object" || json.Unmarshal(raw, &fields) != nil {
		return nil, []validation.Issue{{Code: "invalid_type", Message: "Invalid input: expected object, received " + kind}}
	}
	return fields, nil
}
