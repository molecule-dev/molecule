package hellosign

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"mime/multipart"
	"net/http"
	"net/mail"
	"net/url"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/esign"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

type inputSigner struct {
	Name  string `json:"name"`
	Email string `json:"email_address"`
	Role  string `json:"role,omitempty"`
}

type customField struct {
	Name  string `json:"name"`
	Value any    `json:"value"`
}

type createRequest struct {
	Title     string        `json:"title"`
	Subject   string        `json:"subject"`
	Message   string        `json:"message,omitempty"`
	Signers   []inputSigner `json:"signers"`
	CC        []string      `json:"cc_email_addresses,omitempty"`
	File      []string      `json:"file_url,omitempty"`
	Templates []string      `json:"template_ids,omitempty"`
	Fields    []customField `json:"custom_fields,omitempty"`
	Test      bool          `json:"test_mode,omitempty"`
}

func validEmail(value string) bool {
	mailbox, err := mail.ParseAddress(value)
	return err == nil && mailbox.Address == value && !strings.ContainsAny(value, "\x00\r\n")
}

func createBody(input esign.CreateInput, test bool) (createRequest, error) {
	if strings.TrimSpace(input.Title) == "" || strings.ContainsAny(input.Title, "\x00\r\n") || len(input.Signers) == 0 {
		return createRequest{}, ErrInput
	}
	result := createRequest{Title: input.Title, Subject: input.Title, Message: input.Message,
		CC: input.CCs, Signers: make([]inputSigner, 0, len(input.Signers)), Test: test}
	for _, signer := range input.Signers {
		if strings.TrimSpace(signer.Name) == "" || !validEmail(signer.Email) {
			return createRequest{}, ErrInput
		}
		result.Signers = append(result.Signers, inputSigner{Name: signer.Name, Email: signer.Email, Role: signer.Role})
	}
	for _, cc := range input.CCs {
		if !validEmail(cc) {
			return createRequest{}, ErrInput
		}
	}
	return result, nil
}

func multipartDocument(request createRequest, document esign.Bytes) ([]byte, string, error) {
	if len(document) == 0 || len(document) > documentLimit {
		return nil, "", ErrInput
	}
	var buf bytes.Buffer
	form := multipart.NewWriter(&buf)
	type field struct{ key, value string }
	fields := []field{{"title", request.Title}, {"subject", request.Subject}}
	if request.Test {
		fields = append(fields, field{"test_mode", "1"})
	}
	if request.Message != "" {
		fields = append(fields, field{"message", request.Message})
	}
	for i, signer := range request.Signers {
		prefix := fmt.Sprintf("signers[%d]", i)
		fields = append(fields, field{prefix + "[name]", signer.Name}, field{prefix + "[email_address]", signer.Email})
		if signer.Role != "" {
			fields = append(fields, field{prefix + "[role]", signer.Role})
		}
	}
	for i, address := range request.CC {
		fields = append(fields, field{fmt.Sprintf("cc_email_addresses[%d]", i), address})
	}
	for _, field := range fields {
		if err := form.WriteField(field.key, field.value); err != nil {
			return nil, "", err
		}
	}
	part, err := form.CreateFormFile("file[0]", "document.pdf")
	if err != nil {
		return nil, "", err
	}
	if _, err := part.Write(document); err != nil {
		return nil, "", err
	}
	if err := form.Close(); err != nil {
		return nil, "", err
	}
	return buf.Bytes(), form.FormDataContentType(), nil
}

func templateFields(values map[string]any) ([]customField, error) {
	fields := make([]customField, 0, len(values))
	for _, name := range slices.Sorted(maps.Keys(values)) {
		value := values[name]
		switch value.(type) {
		case string, bool, json.Number, float32, float64, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64:
		default:
			return nil, ErrInput
		}
		if _, err := json.Marshal(value); err != nil {
			return nil, ErrInput
		}
		fields = append(fields, customField{Name: name, Value: value})
	}
	return fields, nil
}

func (p *Provider) CreateSignatureRequest(ctx context.Context, input esign.CreateInput) (esign.SignatureRequest, error) {
	payload, err := createBody(input, !p.config.AllowLiveRequests)
	if err != nil {
		return esign.SignatureRequest{}, err
	}
	request := httpclient.Request{Method: http.MethodPost, URL: "/signature_request/send"}
	switch doc := input.Document.(type) {
	case esign.Bytes:
		body, contentType, err := multipartDocument(payload, doc)
		if err != nil {
			return esign.SignatureRequest{}, err
		}
		request.Header = http.Header{"Content-Type": {contentType}}
		request.Body = body
	case esign.Hosted:
		address, err := url.Parse(doc.URL)
		if err != nil || address.Scheme != "https" || address.Hostname() == "" || address.User != nil {
			return esign.SignatureRequest{}, ErrInput
		}
		payload.File = []string{doc.URL}
		request.Body = payload
	case esign.Template:
		if !idPattern.MatchString(doc.ID) {
			return esign.SignatureRequest{}, ErrInput
		}
		fields, err := templateFields(doc.Prefill)
		if err != nil {
			return esign.SignatureRequest{}, err
		}
		for i := range payload.Signers {
			if payload.Signers[i].Role == "" {
				payload.Signers[i].Role = fmt.Sprintf("Signer %d", i+1)
			}
		}
		payload.Templates, payload.Fields = []string{doc.ID}, fields
		request.URL = "/signature_request/send_with_template"
		request.Body = payload
	default:
		return esign.SignatureRequest{}, ErrInput
	}
	result, err := p.call(ctx, request)
	if err != nil {
		return esign.SignatureRequest{}, err
	}
	return normalize(result)
}
