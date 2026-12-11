// Package smtp sends email using a bounded SMTP connection.
package smtp

import (
	"context"
	"crypto/tls"
	"crypto/x509"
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
	Timeout                     time.Duration // Default for connection, greeting, and socket idle timeouts.
	ConnectionTimeout           time.Duration
	GreetingTimeout             time.Duration
	SocketTimeout               time.Duration
	RootCAs                     *x509.CertPool
}

// Client implements the email transport contract using SMTP submission.
type Client struct {
	cfg        Config
	lifetime   context.Context
	disconnect context.CancelFunc
}

var _ emails.Transport = (*Client)(nil)

// New validates an SMTP submission configuration.
func New(cfg Config) (*Client, error) {
	if cfg.Host == "" || strings.TrimSpace(cfg.Host) != cfg.Host || strings.ContainsAny(cfg.Host, "\r\n\x00") || cfg.Port < 1 || cfg.Port > 65535 ||
		cfg.Timeout < 0 || cfg.ConnectionTimeout < 0 || cfg.GreetingTimeout < 0 || cfg.SocketTimeout < 0 ||
		cfg.Password != "" && cfg.AccessToken != "" || (cfg.Password != "" || cfg.AccessToken != "") && cfg.User == "" ||
		cfg.User != "" && cfg.Password == "" && cfg.AccessToken == "" ||
		strings.ContainsAny(cfg.User+cfg.Password+cfg.AccessToken, "\r\n\x00\x01") {
		return nil, &Error{Code: InvalidConfig, message: "smtp: invalid submission configuration"}
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 30 * time.Second
	}
	for _, timeout := range []*time.Duration{&cfg.ConnectionTimeout, &cfg.GreetingTimeout, &cfg.SocketTimeout} {
		if *timeout == 0 {
			*timeout = cfg.Timeout
		}
	}
	if cfg.RootCAs != nil {
		cfg.RootCAs = cfg.RootCAs.Clone()
	}
	lifetime, disconnect := context.WithCancel(context.Background())
	return &Client{cfg: cfg, lifetime: lifetime, disconnect: disconnect}, nil
}

func (Config) String() string      { return "SMTP configuration" }
func (c Config) GoString() string  { return c.String() }
func (*Client) String() string     { return "SMTP client" }
func (c *Client) GoString() string { return c.String() }

// ErrorCode is the stable classification of an SMTP failure.
type ErrorCode string

const (
	InvalidConfig    ErrorCode = "invalid-config"
	ConnectionFailed ErrorCode = "connection-failed"
	AuthFailed       ErrorCode = "auth-failed"
	TLSRequired      ErrorCode = "tls-required"
	SendFailed       ErrorCode = "send-failed"
	Timeout          ErrorCode = "timeout"
	Disconnected     ErrorCode = "disconnected"
)

// Error exposes the SMTP response code without retaining provider diagnostic text.
type Error struct {
	Code         ErrorCode
	ResponseCode int
	message      string
	cause        error
}

func (e *Error) Error() string { return e.message }
func (e *Error) Unwrap() error { return e.cause }

func (c *Client) safeError(ctx context.Context, code ErrorCode, operation string, err error) error {
	if c.lifetime.Err() != nil {
		return &Error{Code: Disconnected, message: "smtp: disconnected"}
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		return context.Canceled
	}
	var deadline net.Error
	if errors.Is(ctx.Err(), context.DeadlineExceeded) || errors.As(err, &deadline) && deadline.Timeout() {
		return &Error{Code: Timeout, message: "smtp: " + operation + " timed out", cause: context.DeadlineExceeded}
	}
	message := "smtp: " + operation + " failed"
	var reply *textproto.Error
	if errors.As(err, &reply) {
		if reply.Code == 530 || reply.Code == 535 {
			code = AuthFailed
		}
		return &Error{Code: code, ResponseCode: reply.Code, message: message + " with status " + strconv.Itoa(reply.Code)}
	}
	return &Error{Code: code, message: message}
}

// Disconnect cancels active operations and is safe to call more than once.
func (c *Client) Disconnect() error {
	if c.disconnect != nil {
		c.disconnect()
	}
	return nil
}

func (c *Client) connectContext(ctx context.Context) (context.Context, func(), error) {
	if c.lifetime == nil {
		return nil, nil, &Error{Code: InvalidConfig, message: "smtp: submission configuration is required"}
	}
	if c.lifetime.Err() != nil {
		return nil, nil, &Error{Code: Disconnected, message: "smtp: disconnected"}
	}
	active, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(c.lifetime, cancel)
	return active, func() { stop(); cancel() }, nil
}

type idleConnection struct {
	net.Conn
	ctx     context.Context
	timeout time.Duration
}

func (c *idleConnection) deadline() time.Time {
	deadline := time.Now().Add(c.timeout)
	if requested, ok := c.ctx.Deadline(); ok && requested.Before(deadline) {
		return requested
	}
	return deadline
}

func (c *idleConnection) Read(data []byte) (int, error) {
	if err := c.SetReadDeadline(c.deadline()); err != nil {
		return 0, err
	}
	return c.Conn.Read(data)
}

func (c *idleConnection) Write(data []byte) (int, error) {
	if err := c.SetWriteDeadline(c.deadline()); err != nil {
		return 0, err
	}
	return c.Conn.Write(data)
}

func (c *Client) connect(ctx context.Context) (*native.Client, func(), error) {
	dialer := net.Dialer{Timeout: c.cfg.ConnectionTimeout}
	address := net.JoinHostPort(c.cfg.Host, strconv.Itoa(c.cfg.Port))
	tlsConfig := &tls.Config{ServerName: c.cfg.Host, MinVersion: tls.VersionTLS12, RootCAs: c.cfg.RootCAs}
	conn, err := dialer.DialContext(ctx, "tcp", address)
	if err != nil {
		return nil, nil, c.safeError(ctx, ConnectionFailed, "connect", err)
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	cleanup := func() { stop(); _ = conn.Close() }
	bounded := &idleConnection{Conn: conn, ctx: ctx, timeout: c.cfg.ConnectionTimeout}
	var smtpConn net.Conn = bounded
	if c.cfg.ImplicitTLS {
		secured := tls.Client(bounded, tlsConfig)
		handshake, cancel := context.WithTimeout(ctx, c.cfg.ConnectionTimeout)
		err = secured.HandshakeContext(handshake)
		cancel()
		if err != nil {
			cleanup()
			return nil, nil, c.safeError(ctx, TLSRequired, "TLS handshake", err)
		}
		smtpConn = secured
	}
	bounded.timeout = c.cfg.GreetingTimeout
	client, err := native.NewClient(smtpConn, c.cfg.Host)
	if err != nil {
		cleanup()
		return nil, nil, c.safeError(ctx, ConnectionFailed, "greeting", err)
	}
	bounded.timeout = c.cfg.SocketTimeout
	if !c.cfg.ImplicitTLS {
		support, _ := client.Extension("STARTTLS")
		if support {
			if err = client.StartTLS(tlsConfig); err != nil {
				cleanup()
				return nil, nil, c.safeError(ctx, TLSRequired, "starttls", err)
			}
		} else if c.cfg.RequireTLS || c.cfg.Password != "" || c.cfg.AccessToken != "" {
			cleanup()
			return nil, nil, &Error{Code: TLSRequired, message: "smtp: TLS is required"}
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
			return nil, nil, c.safeError(ctx, AuthFailed, "authenticate", err)
		}
	}
	return client, cleanup, nil
}

// Verify confirms that the current configuration can open a usable connection.
func (c *Client) Verify(ctx context.Context) error {
	ctx, stop, err := c.connectContext(ctx)
	if err != nil {
		return err
	}
	defer stop()
	client, closeConnection, err := c.connect(ctx)
	if err != nil {
		return err
	}
	defer closeConnection()
	if err = client.Quit(); err != nil {
		return c.safeError(ctx, ConnectionFailed, "verify", err)
	}
	return nil
}

// SendMail sends a MIME message and preserves SMTP's per-recipient acceptance.
func (c *Client) SendMail(ctx context.Context, message emails.Message) (emails.Result, error) {
	return c.Send(ctx, message, nil)
}

// Send submits a mail with optional repeat values for application headers.
func (c *Client) Send(ctx context.Context, message emails.Message, repeatedHeaders map[string][]string) (emails.Result, error) {
	ctx, stop, err := c.connectContext(ctx)
	if err != nil {
		return emails.Result{}, err
	}
	defer stop()
	recipient, err := recipients(message)
	if err != nil {
		return emails.Result{}, &Error{Code: SendFailed, message: err.Error()}
	}
	id := "<" + uuid.New() + "@molecule.local>"
	data, err := emailwire.MIMEMessageWithHeaders(message, id, repeatedHeaders)
	if err != nil {
		return emails.Result{}, &Error{Code: SendFailed, message: err.Error()}
	}
	client, closeConnection, err := c.connect(ctx)
	if err != nil {
		return emails.Result{}, err
	}
	defer closeConnection()
	if err = client.Mail(message.From.Address); err != nil {
		return emails.Result{}, c.safeError(ctx, SendFailed, "sender", err)
	}
	result := emails.Result{Accepted: make([]string, 0), Rejected: make([]string, 0)}
	var lastRejection error
	for _, address := range recipient {
		if err = client.Rcpt(address); err != nil {
			var reply *textproto.Error
			if !errors.As(err, &reply) || reply.Code == 421 || reply.Code == 530 || reply.Code == 535 {
				return result, c.safeError(ctx, SendFailed, "recipient", err)
			}
			lastRejection = err
			result.Rejected = append(result.Rejected, address)
		} else {
			result.Accepted = append(result.Accepted, address)
		}
	}
	if len(result.Accepted) == 0 {
		return result, c.safeError(ctx, SendFailed, "recipient acceptance", lastRejection)
	}
	response, err := c.submitData(ctx, client.Text, data)
	if err != nil {
		return result, err
	}
	result.MessageID, result.Response = id, response
	// DATA completed. A disconnect during QUIT does not mean the message failed delivery.
	_ = client.Quit()
	return result, nil
}

func (c *Client) submitData(ctx context.Context, text *textproto.Conn, data io.Reader) (string, error) {
	command, err := text.Cmd("DATA")
	if err != nil {
		return "", c.safeError(ctx, SendFailed, "data", err)
	}
	text.StartResponse(command)
	defer text.EndResponse(command)
	if _, _, err = text.ReadResponse(354); err != nil {
		return "", c.safeError(ctx, SendFailed, "data", err)
	}
	writer := text.DotWriter()
	if _, err = io.Copy(writer, data); err != nil {
		return "", c.safeError(ctx, SendFailed, "message body", err)
	}
	if err = writer.Close(); err != nil {
		return "", c.safeError(ctx, SendFailed, "submit", err)
	}
	status, response, err := text.ReadResponse(250)
	if err != nil {
		return "", c.safeError(ctx, SendFailed, "submit", err)
	}
	for _, credential := range []string{c.cfg.Password, c.cfg.AccessToken} {
		if credential != "" {
			response = strings.ReplaceAll(response, credential, "[redacted]")
		}
	}
	response = strings.Map(func(value rune) rune {
		if value == '\n' {
			return ' '
		}
		if value < ' ' && value != '\t' || value == 127 {
			return -1
		}
		return value
	}, response)
	return strconv.Itoa(status) + " " + response, nil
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
