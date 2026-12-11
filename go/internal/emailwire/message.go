// Package emailwire validates vendor-bound message fields before serialization.
package emailwire

import (
	"errors"
	"mime"
	"net/mail"
	"slices"
	"strings"

	"golang.org/x/net/http/httpguts"

	"github.com/molecule-dev/molecule/go/core/emails"
)

func Validate(message emails.Message) error {
	return validate(message, false)
}

// ValidateMIME accepts file attachments as the only content of a MIME message.
func ValidateMIME(message emails.Message) error {
	return validate(message, true)
}

func validate(message emails.Message, allowAttachmentOnly bool) error {
	if len(message.To) == 0 || !OneLine(message.Subject) || message.Text == "" && message.HTML == "" &&
		(!allowAttachmentOnly || len(message.Attachments) == 0) {
		return errors.New("email: recipient, single-line subject and body are required")
	}
	addresses := slices.Concat([]mail.Address{message.From}, message.To, message.CC, message.BCC)
	if message.ReplyTo != nil {
		addresses = append(addresses, *message.ReplyTo)
	}
	for _, address := range addresses {
		if !ValidAddress(address) {
			return errors.New("email: invalid address")
		}
	}
	for _, file := range message.Attachments {
		if file.Filename == "" || !OneLine(file.Filename) || !OneLine(file.ContentID) {
			return errors.New("email: invalid attachment metadata")
		}
		if file.MIMEType != "" {
			if _, _, err := mime.ParseMediaType(file.MIMEType); err != nil {
				return errors.New("email: invalid attachment MIME type")
			}
		}
	}
	return ValidateHeaders(message.Headers)
}

// ValidateHeaders rejects conflicting transport-generated headers and control characters.
func ValidateHeaders(headers map[string]string) error {
	seen := make(map[string]bool, len(headers))
	for key, value := range headers {
		name := strings.ToLower(key)
		if seen[name] {
			return errors.New("email: invalid additional header")
		}
		if err := validateHeader(key, value); err != nil {
			return err
		}
		seen[name] = true
	}
	return nil
}

func validateHeader(key, value string) error {
	if !httpguts.ValidHeaderFieldName(key) || !httpguts.ValidHeaderFieldValue(value) || len(key)+len(value)+2 > 998 {
		return errors.New("email: invalid additional header")
	}
	name := strings.ToLower(key)
	switch name {
	case "from", "sender", "to", "cc", "bcc", "reply-to", "subject", "date", "return-path", "message-id", "mime-version", "received":
		return errors.New("email: additional header conflicts with transport headers")
	}
	if strings.HasPrefix(name, "content-") || strings.HasPrefix(name, "resent-") {
		return errors.New("email: additional header conflicts with transport headers")
	}
	return nil
}

func OneLine(value string) bool { return !strings.ContainsAny(value, "\x00\r\n") }

func ValidAddress(address mail.Address) bool {
	if !OneLine(address.Address) || !OneLine(address.Name) {
		return false
	}
	parsed, err := mail.ParseAddress(address.Address)
	return err == nil && parsed.Address == address.Address
}

func Recipients(addresses []mail.Address) []string {
	result := make([]string, len(addresses))
	for i, address := range addresses {
		result[i] = address.Address
	}
	return result
}
