package hellosign

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strconv"

	"github.com/molecule-dev/molecule/go/core/esign"
)

func eventType(value string) esign.EventType {
	switch esign.EventType(value) {
	case esign.RequestSigned, esign.RequestAllSigned, esign.RequestDeclined, esign.RequestCancelled, esign.RequestExpired:
		return esign.EventType(value)
	case "signature_request_canceled":
		return esign.RequestCancelled
	default:
		return esign.EventUnknown
	}
}

func eventTime(value json.RawMessage) string {
	var text string
	if json.Unmarshal(value, &text) != nil {
		var number json.Number
		if json.Unmarshal(value, &number) != nil {
			return ""
		}
		text = number.String()
	}
	if _, err := strconv.ParseInt(text, 10, 64); err != nil {
		return ""
	}
	return text
}

func (p *Provider) ProcessWebhook(ctx context.Context, _ http.Header, body json.RawMessage) (esign.Event, error) {
	if err := ctx.Err(); err != nil {
		return esign.Event{}, err
	}
	key, err := p.apiKey()
	if err != nil {
		return esign.Event{}, err
	}
	const maxWebhook = 2 << 20
	if len(body) > maxWebhook {
		return esign.Event{}, ErrSignature
	}
	var form struct {
		JSON string `json:"json"`
	}
	if json.Unmarshal(body, &form) == nil && form.JSON != "" {
		body = json.RawMessage(form.JSON)
	}
	var payload struct {
		Event struct {
			Time     json.RawMessage `json:"event_time"`
			Type     string          `json:"event_type"`
			Hash     string          `json:"event_hash"`
			Metadata struct {
				SignatureID string `json:"related_signature_id"`
			} `json:"event_metadata"`
		} `json:"event"`
		Request request `json:"signature_request"`
	}
	if json.Unmarshal(body, &payload) != nil || payload.Event.Type == "" {
		return esign.Event{}, ErrSignature
	}
	at := eventTime(payload.Event.Time)
	auth, err := hex.DecodeString(payload.Event.Hash)
	if err != nil || len(auth) != sha256.Size || at == "" {
		return esign.Event{}, ErrSignature
	}
	mac := hmac.New(sha256.New, []byte(key))
	_, _ = mac.Write([]byte(at + payload.Event.Type))
	if !hmac.Equal(mac.Sum(nil), auth) {
		return esign.Event{}, ErrSignature
	}
	normalized := esign.Event{Type: eventType(payload.Event.Type), SignatureRequestID: payload.Request.ID, Raw: bytes.Clone(body)}
	if payload.Event.Metadata.SignatureID != "" {
		for _, signer := range payload.Request.Signatures {
			if signer.Status == "signed" || signer.Status == "declined" {
				normalized.SignerEmail = signer.Email
				break
			}
		}
	} else if len(payload.Request.Signatures) > 0 {
		normalized.SignerEmail = payload.Request.Signatures[0].Email
	}
	return normalized, nil
}
