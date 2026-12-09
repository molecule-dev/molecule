package gemini

import (
	"encoding/json"
	"fmt"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

const apiKeyName = "GOOGLE_AI_API_KEY"

// SecretDefinitions lists the credential used by Gemini embeddings.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{Key: apiKeyName, Required: &required,
		Description: "Google AI (Gemini) API key — Create a Gemini API key in Google AI Studio.",
		HelpURL:     "https://aistudio.google.com/apikey", Example: "AIza..."}}
}

func missingKey() error {
	service := secrets.New(nil)
	_ = service.Register(SecretDefinitions()...)
	return service.NotConfigured(apiKeyName, "Gemini embeddings")
}

// Error preserves the upstream status and Google's canonical error code.
type Error struct {
	Status int
	Code   string
	cause  error
}

func (e *Error) Error() string {
	if e.Code == "" {
		return fmt.Sprintf("gemini embeddings: upstream returned HTTP %d", e.Status)
	}
	return fmt.Sprintf("gemini embeddings: upstream returned HTTP %d (%s)", e.Status, e.Code)
}

func (e *Error) Unwrap() error { return e.cause }

func vendorError(response httpclient.Response, cause error) error {
	if response.Status == 0 {
		return cause
	}
	failure := &Error{Status: response.Status, cause: cause}
	var envelope struct{ Error struct{ Status string } }
	if len(response.Body) <= 16<<10 && json.Unmarshal(response.Body, &envelope) == nil {
		switch envelope.Error.Status {
		case "CANCELLED", "UNKNOWN", "INVALID_ARGUMENT", "DEADLINE_EXCEEDED", "NOT_FOUND", "ALREADY_EXISTS",
			"PERMISSION_DENIED", "UNAUTHENTICATED", "RESOURCE_EXHAUSTED", "FAILED_PRECONDITION", "ABORTED", "OUT_OF_RANGE",
			"UNIMPLEMENTED", "INTERNAL", "UNAVAILABLE", "DATA_LOSS":
			failure.Code = envelope.Error.Status
		}
	}
	return failure
}
