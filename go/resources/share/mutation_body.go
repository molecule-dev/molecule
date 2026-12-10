package share

import (
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

var expiryFormat = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$`)

type mutationKind uint8

const (
	createGrant mutationKind = iota
	updateGrant
	createLink
)

type mutationInput struct {
	ref       Ref
	principal Principal
	role      *Role
	expiry    resourcewire.Optional[*time.Time]
}

func readMutation(w http.ResponseWriter, r *http.Request, kind mutationKind) (mutationInput, bool) {
	var body json.RawMessage
	if !httpmiddleware.ParseJSONValue(r, w, &body) {
		return mutationInput{}, false
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(body, &fields) != nil || fields == nil {
		writeMutationValidation(w, ": Invalid input: expected object, received "+resourcewire.JSONType(body))
		return mutationInput{}, false
	}
	var input mutationInput
	var issues []string
	if kind != updateGrant {
		input.ref.Type = mutationReference(fields, "resourceType", &issues)
		input.ref.ID = mutationReference(fields, "resourceId", &issues)
	}
	if kind == createGrant {
		var principalType PrincipalType
		_ = json.Unmarshal(fields["principalType"], &principalType)
		if !validPrincipalType(principalType) {
			issues = append(issues, `principalType: Invalid option: expected one of "user"|"team"|"public"`)
		}
		principalID := mutationReference(fields, "principalId", &issues)
		if principalType == Public && principalID != "" && principalID != "*" {
			issues = append(issues, "principalId: Public grants require *")
		}
		input.principal = Principal{Type: principalType, ID: principalID}
	}
	if field, exists := fields["role"]; exists || kind != updateGrant {
		var role Role
		_ = json.Unmarshal(field, &role)
		if rank(role) == 0 {
			issues = append(issues, `role: Invalid option: expected one of "viewer"|"commenter"|"editor"|"owner"`)
		} else {
			input.role = &role
		}
	}
	if field, exists := fields["expiresAt"]; exists {
		input.expiry.Set = true
		switch fieldType := resourcewire.JSONType(field); fieldType {
		case "null":
		case "string":
			var value string
			_ = json.Unmarshal(field, &value)
			at, err := time.Parse(time.RFC3339Nano, value)
			if err != nil || !expiryFormat.MatchString(value) || !validExpiry(&at) {
				issues = append(issues, "expiresAt: Invalid ISO datetime")
			} else {
				input.expiry.Value = &at
			}
		default:
			issues = append(issues, "expiresAt: Invalid input: expected string, received "+fieldType)
		}
	}
	if len(issues) != 0 {
		writeMutationValidation(w, strings.Join(issues, ", "))
		return mutationInput{}, false
	}
	return input, true
}

func mutationReference(fields map[string]json.RawMessage, name string, issues *[]string) string {
	value, problems := resourcewire.ReadStringField(name, fields[name], 1, 255)
	*issues = append(*issues, problems...)
	if value == nil || len(problems) > 0 {
		return ""
	}
	if strings.ContainsRune(*value, 0) {
		*issues = append(*issues, name+": Invalid string")
	} else if !validReference(*value) {
		*issues = append(*issues, name+": Too big: expected string to have <=255 characters")
	}
	return *value
}

func writeMutationValidation(w http.ResponseWriter, message string) {
	httpmiddleware.WriteJSON(w, http.StatusBadRequest, httpmiddleware.ErrorBody{Error: message, ErrorKey: "share.error.validationFailed"})
}
