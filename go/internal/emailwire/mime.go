package emailwire

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"maps"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net/mail"
	"net/textproto"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/emails"
)

// MIMEMessage serializes validated envelope addresses and omits the BCC header.
func MIMEMessage(message emails.Message, id string) (*bytes.Buffer, error) {
	return MIMEMessageWithHeaders(message, id, nil)
}

// MIMEMessageWithHeaders accepts ordered repeat values for additional headers.
func MIMEMessageWithHeaders(message emails.Message, id string, repeated map[string][]string) (*bytes.Buffer, error) {
	hasBody := message.Text != "" || message.HTML != ""
	if strings.ContainsAny(message.Subject, "\r\n\x00") || !hasBody && len(message.Attachments) == 0 {
		return nil, errors.New("email: invalid subject or empty body")
	}
	if err := ValidateHeaders(message.Headers); err != nil {
		return nil, err
	}
	if len(repeated) > 0 {
		seen := make(map[string]bool, len(message.Headers)+len(repeated))
		for key := range message.Headers {
			seen[strings.ToLower(key)] = true
		}
		for name, values := range repeated {
			key := strings.ToLower(name)
			if seen[key] || len(values) == 0 {
				return nil, errors.New("email: invalid additional header")
			}
			seen[key] = true
			for _, value := range values {
				if err := validateHeader(name, value); err != nil {
					return nil, err
				}
			}
		}
	}
	out := new(bytes.Buffer)
	fmt.Fprintf(out, "From: %s\r\n", message.From.String())
	addressHeader(out, "To", message.To)
	addressHeader(out, "Cc", message.CC)
	if message.ReplyTo != nil {
		addressHeader(out, "Reply-To", []mail.Address{*message.ReplyTo})
	}
	fmt.Fprintf(out, "Subject: %s\r\nDate: %s\r\nMessage-ID: %s\r\nMIME-Version: 1.0\r\n",
		mime.QEncoding.Encode("utf-8", message.Subject), time.Now().Format(time.RFC1123Z), id)
	for _, key := range slices.Sorted(maps.Keys(message.Headers)) {
		fmt.Fprintf(out, "%s: %s\r\n", key, mime.QEncoding.Encode("utf-8", message.Headers[key]))
	}
	for _, key := range slices.Sorted(maps.Keys(repeated)) {
		for _, value := range repeated[key] {
			fmt.Fprintf(out, "%s: %s\r\n", key, mime.QEncoding.Encode("utf-8", value))
		}
	}
	var related, attached []emails.Attachment
	for _, file := range message.Attachments {
		if message.HTML != "" && file.ContentID != "" {
			related = append(related, file)
		} else {
			attached = append(attached, file)
		}
	}
	var body []byte
	var header textproto.MIMEHeader
	if hasBody {
		var err error
		body, header, err = bodyPart(message.Text, message.HTML, related)
		if err != nil {
			return nil, err
		}
	}
	if len(attached) == 0 {
		writeRootHeaders(out, header)
		out.Write(body)
		return out, nil
	}
	if !hasBody && len(attached) == 1 {
		file := attached[0]
		header, err := attachmentHeaders(file)
		if err != nil {
			return nil, err
		}
		writeRootHeaders(out, header)
		return out, writeAttachment(out, file.Content)
	}
	mixed := multipart.NewWriter(out)
	fmt.Fprintf(out, "Content-Type: %s\r\n\r\n", mime.FormatMediaType("multipart/mixed", map[string]string{"boundary": mixed.Boundary()}))
	if hasBody {
		if err := writePart(mixed, header, body); err != nil {
			return nil, err
		}
	}
	for _, file := range attached {
		if err := attachment(mixed, file); err != nil {
			return nil, err
		}
	}
	if err := mixed.Close(); err != nil {
		return nil, err
	}
	return out, nil
}

func writeRootHeaders(out *bytes.Buffer, headers textproto.MIMEHeader) {
	for _, key := range slices.Sorted(maps.Keys(headers)) {
		for _, value := range headers[key] {
			fmt.Fprintf(out, "%s: %s\r\n", key, value)
		}
	}
	out.WriteString("\r\n")
}

func addressHeader(w io.Writer, name string, addresses []mail.Address) {
	if len(addresses) == 0 {
		return
	}
	wire := make([]string, len(addresses))
	for i, address := range addresses {
		wire[i] = address.String()
	}
	fmt.Fprintf(w, "%s: %s\r\n", name, strings.Join(wire, ", "))
}

func bodyPart(text, html string, inline []emails.Attachment) ([]byte, textproto.MIMEHeader, error) {
	plainHeader := textHeader("plain")
	if html == "" {
		return quote(new(bytes.Buffer), text), plainHeader, nil
	}
	htmlBody, htmlHeader, err := htmlPart(html, inline)
	if err != nil || text == "" {
		return htmlBody, htmlHeader, err
	}
	body := new(bytes.Buffer)
	alternative := multipart.NewWriter(body)
	if err := writePart(alternative, plainHeader, quote(new(bytes.Buffer), text)); err != nil {
		return nil, nil, err
	}
	if err := writePart(alternative, htmlHeader, htmlBody); err != nil {
		return nil, nil, err
	}
	if err := alternative.Close(); err != nil {
		return nil, nil, err
	}
	contentType := mime.FormatMediaType("multipart/alternative", map[string]string{"boundary": alternative.Boundary()})
	return body.Bytes(), textproto.MIMEHeader{"Content-Type": {contentType}}, nil
}

func htmlPart(html string, inline []emails.Attachment) ([]byte, textproto.MIMEHeader, error) {
	htmlBody, header := quote(new(bytes.Buffer), html), textHeader("html")
	if len(inline) == 0 {
		return htmlBody, header, nil
	}
	body := new(bytes.Buffer)
	related := multipart.NewWriter(body)
	if err := writePart(related, header, htmlBody); err != nil {
		return nil, nil, err
	}
	for _, file := range inline {
		if err := attachment(related, file); err != nil {
			return nil, nil, err
		}
	}
	if err := related.Close(); err != nil {
		return nil, nil, err
	}
	contentType := mime.FormatMediaType("multipart/related", map[string]string{"boundary": related.Boundary(), "type": "text/html"})
	return body.Bytes(), textproto.MIMEHeader{"Content-Type": {contentType}}, nil
}

func textHeader(subtype string) textproto.MIMEHeader {
	return textproto.MIMEHeader{"Content-Type": {"text/" + subtype + "; charset=UTF-8"}, "Content-Transfer-Encoding": {"quoted-printable"}}
}

func writePart(writer *multipart.Writer, header textproto.MIMEHeader, content []byte) error {
	part, err := writer.CreatePart(header)
	if err != nil {
		return err
	}
	_, err = part.Write(content)
	return err
}

func quote(body *bytes.Buffer, content string) []byte {
	writer := quotedprintable.NewWriter(body)
	// bytes.Buffer writes do not fail.
	_, _ = writer.Write([]byte(content))
	_ = writer.Close()
	return body.Bytes()
}

func attachment(parent *multipart.Writer, data emails.Attachment) error {
	header, err := attachmentHeaders(data)
	if err != nil {
		return err
	}
	part, err := parent.CreatePart(header)
	if err != nil {
		return err
	}
	return writeAttachment(part, data.Content)
}

func attachmentHeaders(data emails.Attachment) (textproto.MIMEHeader, error) {
	if data.Filename == "" || strings.ContainsAny(data.Filename+data.ContentID, "\r\n\x00") {
		return nil, errors.New("email: invalid attachment metadata")
	}
	kind := data.MIMEType
	if kind == "" {
		kind = "application/octet-stream"
	}
	parsed, params, err := mime.ParseMediaType(kind)
	if err != nil {
		return nil, errors.New("email: invalid attachment MIME type")
	}
	delivery := "attachment"
	if data.ContentID != "" && strings.HasPrefix(parsed, "image/") {
		delivery = "inline"
	}
	header := textproto.MIMEHeader{
		"Content-Type":              {mime.FormatMediaType(parsed, params)},
		"Content-Transfer-Encoding": {"base64"},
		"Content-Disposition":       {mime.FormatMediaType(delivery, map[string]string{"filename": data.Filename})},
	}
	if data.ContentID != "" {
		header.Set("Content-ID", "<"+strings.ReplaceAll(strings.ReplaceAll(data.ContentID, "<", ""), ">", "")+">")
	}
	return header, nil
}

func writeAttachment(part io.Writer, content []byte) error {
	for offset := 0; offset < len(content); offset += 57 {
		end := min(offset+57, len(content))
		if _, err := io.WriteString(part, base64.StdEncoding.EncodeToString(content[offset:end])+"\r\n"); err != nil {
			return err
		}
	}
	return nil
}
