package user

import (
	"bytes"
	"encoding/json"
	"maps"
	"strings"
	"unicode"

	"github.com/molecule-dev/molecule/go/core/database"
)

// NormalizeEmail trims surrounding whitespace (including UTF-8 BOM) and
// lowercases an email address for canonical storage and lookup.
// Returns an empty string when the input is blank.
func NormalizeEmail(email string) string {
	trimmed := strings.TrimFunc(email, func(r rune) bool {
		return unicode.IsSpace(r) || r == '\ufeff'
	})
	return strings.ToLower(trimmed)
}

// SensitiveUserColumns returns the denylist of user-row columns that must never
// appear in client-facing responses.
func SensitiveUserColumns() []string {
	return []string{
		"oauthData",
		"oauthId",
		"emailConfirmationToken",
		"emailConfirmationTokenAt",
		"passwordResetToken",
		"passwordResetTokenAt",
		"passwordHash",
		"twoFactorSecret",
		"pendingTwoFactorSecret",
		"anonymousSecretHash",
		"anonymousSecret",
		"stripeCustomerId",
	}
}

// StripSensitiveUserColumns returns a shallow copy of row with every column in
// SensitiveUserColumns removed. The input map is not mutated.
func StripSensitiveUserColumns[T ~map[string]any](row T) T {
	if row == nil {
		return nil
	}
	safe := maps.Clone(row)
	for _, col := range SensitiveUserColumns() {
		delete(safe, col)
	}
	return safe
}

// IsNestedBody reports whether a request body nests signup credentials under a
// "user" object carrying a "password" key (e.g. {"user":{"username":"a","password":"b"}}).
func IsNestedBody(body any) bool {
	if body == nil {
		return false
	}
	switch v := body.(type) {
	case map[string]any:
		return nestedUserHasPassword(v["user"])
	case database.Record:
		return nestedUserHasPassword(v["user"])
	case json.RawMessage:
		return nestedJSONHasPassword(v)
	case []byte:
		return nestedJSONHasPassword(v)
	default:
		return false
	}
}

func nestedUserHasPassword(user any) bool {
	switch nested := user.(type) {
	case map[string]any:
		_, ok := nested["password"]
		return ok
	case database.Record:
		_, ok := nested["password"]
		return ok
	case json.RawMessage:
		return jsonObjectHasKey(nested, "password")
	case []byte:
		return jsonObjectHasKey(nested, "password")
	default:
		return false
	}
}

func nestedJSONHasPassword(raw []byte) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return false
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &top); err != nil {
		return false
	}
	userRaw, ok := top["user"]
	if !ok {
		return false
	}
	return jsonObjectHasKey(userRaw, "password")
}

func jsonObjectHasKey(raw []byte, key string) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return false
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil {
		return false
	}
	_, ok := obj[key]
	return ok
}
