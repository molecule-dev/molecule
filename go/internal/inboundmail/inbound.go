// Package inboundmail shares email normalization between inbound adapters.
package inboundmail

import (
	"context"
	"encoding/base64"
	"net/mail"
	"net/textproto"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/emailsinbound"
	"github.com/molecule-dev/molecule/go/internal/emailwire"
)

const MaxRequestBytes = 32 << 20

func MessageID(value string) string {
	return strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(value), "<"), ">")
}

func References(value string) []string {
	var result []string
	for _, entry := range strings.Fields(value) {
		if id := MessageID(entry); id != "" {
			result = append(result, id)
		}
	}
	return result
}

func DispatchReply(ctx context.Context, transport emails.Transport, email emailsinbound.Message, reply emailsinbound.Reply) (emailsinbound.ReplyResult, error) {
	if transport == nil {
		return emailsinbound.ReplyResult{}, emailsinbound.ErrReplySupport
	}
	var fromAddress string
	if reply.From != nil {
		fromAddress = *reply.From
	} else if len(email.To) != 0 {
		fromAddress = email.To[0]
	}
	from, fromErr := mail.ParseAddress(fromAddress)
	to, toErr := mail.ParseAddress(email.From)
	if fromErr != nil || toErr != nil {
		return emailsinbound.ReplyResult{}, emailsinbound.ErrReply
	}
	message := emails.Message{From: *from, To: []mail.Address{*to}, Subject: "Re: " + email.Subject,
		Text: reply.TextBody, HTML: reply.HTMLBody, Headers: make(map[string]string, 2+len(reply.Headers))}
	if reply.Subject != nil {
		message.Subject = *reply.Subject
	}
	if email.MessageID != "" {
		message.Headers["In-Reply-To"] = "<" + email.MessageID + ">"
		refs := slices.Concat(email.References, []string{email.MessageID})
		for i, ref := range refs {
			refs[i] = "<" + ref + ">"
		}
		message.Headers["References"] = strings.Join(refs, " ")
	}
	if err := emailwire.ValidateHeaders(reply.Headers); err != nil {
		return emailsinbound.ReplyResult{}, emailsinbound.ErrReply
	}
	for key, value := range reply.Headers {
		message.Headers[textproto.CanonicalMIMEHeaderKey(key)] = value
	}
	for _, file := range reply.Attachments {
		content, err := base64.StdEncoding.DecodeString(file.ContentBase64)
		if err != nil {
			return emailsinbound.ReplyResult{}, emailsinbound.ErrReply
		}
		message.Attachments = append(message.Attachments, emails.Attachment{Filename: file.Name, Content: content,
			MIMEType: file.ContentType, ContentID: file.ContentID})
	}
	if err := emailwire.Validate(message); err != nil {
		return emailsinbound.ReplyResult{}, emailsinbound.ErrReply
	}
	result, err := transport.SendMail(ctx, message)
	return emailsinbound.ReplyResult{ID: result.MessageID}, err
}
