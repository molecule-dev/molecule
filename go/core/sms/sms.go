// Package sms defines the application-scoped SMS provider contract.
package sms

import (
	"context"
	"errors"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const Category = "sms"

type Status string

const (
	Queued    Status = "queued"
	Sent      Status = "sent"
	Delivered Status = "delivered"
	Failed    Status = "failed"
)

var (
	ErrInvalid        = errors.New("sms: invalid recipient, message or delivery settings")
	ErrSenderRequired = errors.New("sms: sender is required")
	ErrStatusPolling  = errors.New("sms: provider does not support polling delivery status")
	ErrScheduling     = errors.New("sms: provider does not support scheduled messages")
)

type Options struct {
	From        string    `json:"from,omitempty"`
	ScheduledAt time.Time `json:"scheduledAt,omitzero"`
	CallbackURL string    `json:"callbackUrl,omitempty"`
}

type Result struct {
	ID     string `json:"id"`
	Status Status `json:"status"`
	To     string `json:"to"`
}

type Message struct {
	To      string  `json:"to"`
	Message string  `json:"message"`
	Options Options `json:"options"`
}

type BatchResult struct {
	Results    []Result `json:"results"`
	Total      int      `json:"total"`
	Successful int      `json:"successful"`
	Failed     int      `json:"failed"`
}

type Delivery struct {
	ID          string    `json:"id"`
	Status      Status    `json:"status"`
	DeliveredAt time.Time `json:"deliveredAt,omitzero"`
	Error       string    `json:"error,omitempty"`
}

type Provider interface {
	Send(context.Context, string, string, Options) (Result, error)
	SendBulk(context.Context, []Message) BatchResult
	GetStatus(context.Context, string) (Delivery, error)
}

type Sender interface {
	Send(context.Context, string, string, Options) (Result, error)
}

var e164 = regexp.MustCompile(`^\+[1-9][0-9]{1,14}$`)

func Validate(to, message string, options Options) error {
	if !e164.MatchString(to) || message == "" || !utf8.ValidString(message) || utf8.RuneCountInString(message) > 1600 ||
		strings.ContainsAny(options.From, "\r\n") || len(options.From) > 128 {
		return ErrInvalid
	}
	if options.CallbackURL != "" {
		callback, err := url.Parse(options.CallbackURL)
		if err != nil || callback.Hostname() == "" || callback.User != nil || callback.Fragment != "" ||
			len(options.CallbackURL) > 2048 || callback.Scheme != "https" && callback.Scheme != "http" {
			return ErrInvalid
		}
	}
	return nil
}

// SendBulk preserves input order and records each failure while continuing the batch.
func SendBulk(ctx context.Context, provider Sender, messages []Message) BatchResult {
	out := BatchResult{Results: make([]Result, 0, len(messages)), Total: len(messages)}
	for _, message := range messages {
		result := Result{To: message.To, Status: Failed}
		if ctx.Err() == nil {
			if actual, err := provider.Send(ctx, message.To, message.Message, message.Options); err == nil {
				result = actual
			}
		}
		if result.Status == Failed {
			out.Failed++
		} else {
			out.Successful++
		}
		out.Results = append(out.Results, result)
	}
	return out
}
