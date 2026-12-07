// Package smtp sends email using a bounded SMTP connection.
package smtp

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/mail"
	native "net/smtp"
	"net/textproto"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/internal/emailwire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// Config chooses SMTP addressing, time bounds, and optional credentials.
type Config struct {
	Host                        string
	Port                        int
	ImplicitTLS                 bool
	RequireTLS                  bool
	User, Password, AccessToken string
	Timeout                     time.Duration
}

// Client implements the email transport contract using SMTP submission.
type Client struct{ cfg Config }

var _ emails.Transport = (*Client)(nil)

// New validates an SMTP submission configuration.
func New(cfg Config) (*Client, error) {
	if cfg.Host == "" || strings.ContainsAny(cfg.Host, "\r\n\x00") || cfg.Port < 1 || cfg.Port > 65535 ||
		cfg.Timeout < 0 || cfg.Password != "" && cfg.AccessToken != "" ||
		(cfg.Password != "" || cfg.AccessToken != "") && cfg.User == "" {
		return nil, errors.New("smtp: invalid submission configuration")
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 30 * time.Second
	}
	return &Client{cfg: cfg}, nil
}

type failure struct {
	operation string
	status    int
}

func (e failure) Error() string {
	if e.status > 0 {
		return "smtp: " + e.operation + " failed with status " + strconv.Itoa(e.status)
	}
	return "smtp: " + e.operation + " failed"
}

func safeError(operation string, err error) error {
	var reply *textproto.Error
	if errors.As(err, &reply) {
		return failure{operation, reply.Code}
	}
	return failure{operation, 0}
}

func (c *Client) connect(ctx context.Context) (*native.Client, func(), error) {
	dialer := net.Dialer{Timeout: c.cfg.Timeout}
	address := net.JoinHostPort(c.cfg.Host, strconv.Itoa(c.cfg.Port))
	tlsConfig := &tls.Config{ServerName: c.cfg.Host, MinVersion: tls.VersionTLS12}
	var conn net.Conn
	var err error
	if c.cfg.ImplicitTLS {
		dial := tls.Dialer{NetDialer: &dialer, Config: tlsConfig}
		conn, err = dial.DialContext(ctx, "tcp", address)
	} else {
		conn, err = dialer.DialContext(ctx, "tcp", address)
	}
	if err != nil {
		if ctx.Err() != nil {
			return nil, nil, ctx.Err()
		}
		return nil, nil, safeError("connect", err)
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	cleanup := func() { stop(); _ = conn.Close() }
	deadline := time.Now().Add(c.cfg.Timeout)
	if requested, ok := ctx.Deadline(); ok && requested.Before(deadline) {
		deadline = requested
	}
	if err = conn.SetDeadline(deadline); err != nil {
		cleanup()
		return nil, nil, safeError("deadline", err)
	}
	client, err := native.NewClient(conn, c.cfg.Host)
	if err != nil {
		cleanup()
		return nil, nil, safeError("greeting", err)
	}
	if !c.cfg.ImplicitTLS {
		support, _ := client.Extension("STARTTLS")
		if support {
			if err = client.StartTLS(tlsConfig); err != nil {
				cleanup()
				return nil, nil, safeError("starttls", err)
			}
		} else if c.cfg.RequireTLS || c.cfg.Password != "" || c.cfg.AccessToken != "" {
			cleanup()
			return nil, nil, errors.New("smtp: TLS is required")
		}
	}
	var authentication native.Auth
	if c.cfg.Password != "" {
		authentication = native.PlainAuth("", c.cfg.User, c.cfg.Password, c.cfg.Host)
	}
	if c.cfg.AccessToken != "" {
		authentication = xoauth2{user: c.cfg.User, token: c.cfg.AccessToken}
	}
	if authentication != nil {
		if err = client.Auth(authentication); err != nil {
			cleanup()
			return nil, nil, safeError("authenticate", err)
		}
	}
	return client, cleanup, nil
}

// Verify confirms that the current configuration can open a usable connection.
func (c *Client) Verify(ctx context.Context) error {
	client, closeConnection, err := c.connect(ctx)
	if err != nil {
		return err
	}
	defer closeConnection()
	if err = client.Quit(); err != nil {
		return safeError("verify", err)
	}
	return nil
}

// SendMail sends a MIME message and preserves SMTP's per-recipient acceptance.
func (c *Client) SendMail(ctx context.Context, message emails.Message) (emails.Result, error) {
	recipient, err := recipients(message)
	if err != nil {
		return emails.Result{}, err
	}
	id := "<" + uuid.New() + "@molecule.local>"
	data, err := emailwire.MIMEMessage(message, id)
	if err != nil {
		return emails.Result{}, err
	}
	client, closeConnection, err := c.connect(ctx)
	if err != nil {
		return emails.Result{}, err
	}
	defer closeConnection()
	if err = client.Mail(message.From.Address); err != nil {
		return emails.Result{}, safeError("sender", err)
	}
	result := emails.Result{Accepted: make([]string, 0), Rejected: make([]string, 0)}
	for _, address := range recipient {
		if err = client.Rcpt(address); err != nil {
			var reply *textproto.Error
			if !errors.As(err, &reply) {
				return emails.Result{}, safeError("recipient", err)
			}
			result.Rejected = append(result.Rejected, address)
		} else {
			result.Accepted = append(result.Accepted, address)
		}
	}
	if len(result.Accepted) == 0 {
		return result, errors.New("smtp: all recipients were rejected")
	}
	writer, err := client.Data()
	if err != nil {
		return result, safeError("data", err)
	}
	if _, err = io.Copy(writer, data); err != nil {
		return result, safeError("message body", err)
	}
	if err = writer.Close(); err != nil {
		return result, safeError("submit", err)
	}
	result.MessageID = id
	result.Response = "250 accepted"
	// DATA completed. A disconnect during QUIT does not mean the message failed delivery.
	_ = client.Quit()
	return result, nil
}

func recipients(message emails.Message) ([]string, error) {
	addresses := make([]string, 0, len(message.To)+len(message.CC)+len(message.BCC))
	if err := validAddress(message.From); err != nil {
		return nil, err
	}
	if message.ReplyTo != nil {
		if err := validAddress(*message.ReplyTo); err != nil {
			return nil, err
		}
	}
	for _, list := range [][]mail.Address{message.To, message.CC, message.BCC} {
		for _, entry := range list {
			if err := validAddress(entry); err != nil {
				return nil, err
			}
			addresses = append(addresses, entry.Address)
		}
	}
	if len(addresses) == 0 {
		return nil, errors.New("smtp: at least one recipient is required")
	}
	return addresses, nil
}

func validAddress(address mail.Address) error {
	if strings.ContainsAny(address.Name+address.Address, "\r\n\x00") {
		return errors.New("smtp: invalid address")
	}
	parsed, err := mail.ParseAddress(address.Address)
	if err != nil || parsed.Address != address.Address {
		return errors.New("smtp: invalid address")
	}
	return nil
}

type xoauth2 struct{ user, token string }

func (a xoauth2) Start(server *native.ServerInfo) (string, []byte, error) {
	if !server.TLS {
		return "", nil, errors.New("smtp: XOAUTH2 requires TLS")
	}
	return "XOAUTH2", []byte("user=" + a.user + "\x01auth=Bearer " + a.token + "\x01\x01"), nil
}
func (a xoauth2) Next(_ []byte, more bool) ([]byte, error) {
	if more {
		return []byte{}, nil
	}
	return nil, nil
}
