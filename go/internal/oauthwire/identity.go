package oauthwire

import (
	"encoding/json"
	"errors"
	"math"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/secrets"
)

// Subject accepts opaque strings and positive numeric identifiers in JavaScript's safe integer range.
func Subject(raw json.RawMessage) string {
	var subject string
	if json.Unmarshal(raw, &subject) == nil {
		return strings.TrimSpace(subject)
	}
	const maxSafe = 1<<53 - 1
	number, err := strconv.ParseFloat(string(raw), 64)
	if err != nil || number <= 0 || number > maxSafe || math.Trunc(number) != number {
		return ""
	}
	return strconv.FormatUint(uint64(number), 10)
}

// NotConfigured preserves the OAuth configuration sentinel and exposes the setup instructions.
func NotConfigured(key, capability string, definitions []secrets.Definition) error {
	service := secrets.New(nil)
	_ = service.Register(definitions...)
	return errors.Join(ErrConfiguration, service.NotConfigured(key, capability))
}
