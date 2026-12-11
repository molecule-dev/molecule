package message

import (
	"encoding/json"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type SendInput struct {
	Body        string
	Attachments []Attachment
}

// DecodeThreadInput parses the public message thread request schema.
func DecodeThreadInput(raw json.RawMessage) (string, []string) {
	fields, issues := requestObject(raw, "")
	if len(issues) != 0 {
		return "", issues
	}
	participant, issues := resourcewire.ReadStringField("participantId", fields["participantId"], 1, 255)
	return value(participant), issues
}

// DecodeEditInput parses the public message edit schema.
func DecodeEditInput(raw json.RawMessage) (string, []string) {
	fields, issues := requestObject(raw, "")
	if len(issues) != 0 {
		return "", issues
	}
	return requestBody(fields["body"])
}

// DecodeSendInput parses the public message and attachment request schema.
func DecodeSendInput(raw json.RawMessage) (SendInput, []string) {
	fields, issues := requestObject(raw, "")
	if len(issues) != 0 {
		return SendInput{}, issues
	}
	body, issues := requestBody(fields["body"])
	attachments, attachmentIssues := requestAttachments(fields["attachments"])
	return SendInput{Body: body, Attachments: attachments}, append(issues, attachmentIssues...)
}

func requestObject(raw json.RawMessage, field string) (map[string]json.RawMessage, []string) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return nil, []string{field + ": Invalid input: expected object, received " + validation.JSONType(raw)}
	}
	return fields, nil
}

func requestBody(raw json.RawMessage) (string, []string) {
	body, issues := resourcewire.ReadStringField("body", raw, 1, 10_000)
	if body != nil && *body != "" && strings.TrimFunc(*body, validation.JavaScriptWhitespace) == "" {
		issues = append(issues, "body: Message body must be non-empty")
	}
	return value(body), issues
}

func requestAttachments(raw json.RawMessage) ([]Attachment, []string) {
	if len(raw) == 0 {
		return nil, nil
	}
	var values []json.RawMessage
	if err := json.Unmarshal(raw, &values); err != nil || values == nil {
		return nil, []string{"attachments: Invalid input: expected array, received " + validation.JSONType(raw)}
	}
	attachments := make([]Attachment, 0, min(20, len(values)))
	var issues []string
	for i, item := range values {
		field := "attachments." + strconv.Itoa(i)
		fields, objectIssues := requestObject(item, field)
		if len(objectIssues) != 0 {
			issues = append(issues, objectIssues...)
			continue
		}
		url, urlIssues := resourcewire.ReadStringField(field+".url", fields["url"], 0, 2048)
		if url != nil && !validAttachmentURL(*url) {
			issues = append(issues, field+".url: Invalid URL")
		}
		issues = append(issues, urlIssues...)
		mime, mimeIssues := resourcewire.ReadStringField(field+".mime", fields["mime"], 1, 255)
		issues = append(issues, mimeIssues...)
		if len(values) <= 20 {
			attachments = append(attachments, Attachment{URL: value(url), MIME: value(mime)})
		}
	}
	if len(values) > 20 {
		issues = append(issues, "attachments: Too big: expected array to have <=20 items")
	}
	return attachments, issues
}
