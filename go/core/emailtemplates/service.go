package emailtemplates

import (
	"context"
	"errors"
	"fmt"
	"net/mail"
	"strings"

	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var (
	ErrUnknownTemplate = errors.New("email templates: unknown template")
	ErrUnbonded        = errors.New("email templates: email transport is not configured")
	ErrInvalidSubject  = errors.New("email templates: a subject must fit on one line")
)

type Variables map[string]any

type Rendered struct {
	Subject string  `json:"subject"`
	Text    string  `json:"text"`
	HTML    *string `json:"html,omitempty"`
}

type SendOptions struct {
	From        mail.Address
	To, CC, BCC []mail.Address
	ReplyTo     *mail.Address
	Variables   Variables
	Locale      string
}

func (s *Service) Render(template Template, values Variables, locale string) Rendered {
	translator, _ := bond.GetSingleton[i18n.Provider](s.bonds, i18n.Category)
	return Render(template, values, translator, locale)
}

func (s *Service) Send(ctx context.Context, key string, options SendOptions) (emails.Result, error) {
	template, found := s.Get(key)
	if !found {
		translator, _ := bond.GetSingleton[i18n.Provider](s.bonds, i18n.Category)
		message := translate(translator, "emailTemplates.error.unknownTemplate", `sendTemplate: no template registered with key "{{key}}".`, options.Locale)
		return emails.Result{}, fmt.Errorf("%w: %s", ErrUnknownTemplate, fillText(message, Variables{"key": key}))
	}
	transport, found := bond.GetSingleton[emails.Transport](s.bonds, emails.Category)
	if !found {
		return emails.Result{}, ErrUnbonded
	}
	rendered := s.Render(template, options.Variables, options.Locale)
	if strings.ContainsAny(rendered.Subject, "\r\n\x00") {
		return emails.Result{}, ErrInvalidSubject
	}
	message := emails.Message{From: options.From, To: options.To, CC: options.CC, BCC: options.BCC, ReplyTo: options.ReplyTo,
		Subject: rendered.Subject, Text: rendered.Text, SubjectKey: template.SubjectKey, TextKey: template.TextKey, HTMLKey: template.HTMLKey}
	if rendered.HTML != nil {
		message.HTML = *rendered.HTML
	}
	return transport.SendMail(ctx, message)
}
