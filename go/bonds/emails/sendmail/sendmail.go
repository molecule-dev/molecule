// Package sendmail queues a MIME message through a local sendmail binary.
package sendmail

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"time"

	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/internal/emailwire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type Config struct {
	Path      string
	Timeout   time.Duration
	OnFailure func()
}

type Provider struct{ config Config }

var _ emails.Transport = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Path == "" {
		config.Path = os.Getenv("SENDMAIL_PATH")
	}
	if config.Path == "" {
		config.Path = "/usr/sbin/sendmail"
	}
	if !emailwire.OneLine(config.Path) || config.Timeout < 0 {
		return nil, errors.New("sendmail: invalid command configuration")
	}
	if config.Timeout == 0 {
		config.Timeout = 30 * time.Second
	}
	return &Provider{config: config}, nil
}

func (p *Provider) SendMail(ctx context.Context, message emails.Message) (result emails.Result, err error) {
	defer func() {
		if err != nil && p.config.OnFailure != nil {
			defer func() { _ = recover() }()
			p.config.OnFailure()
		}
	}()
	if err := emailwire.Validate(message); err != nil {
		return emails.Result{}, err
	}
	id := "<" + uuid.New() + "@molecule.local>"
	mime, err := emailwire.MIMEMessage(message, id)
	if err != nil {
		return emails.Result{}, err
	}
	recipients := emailwire.Recipients(message.To)
	recipients = append(recipients, emailwire.Recipients(message.CC)...)
	recipients = append(recipients, emailwire.Recipients(message.BCC)...)
	args := append([]string{"-i", "-f", message.From.Address, "--"}, recipients...)
	ctx, cancel := context.WithTimeout(ctx, p.config.Timeout)
	defer cancel()
	command := exec.CommandContext(ctx, p.config.Path, args...)
	command.Stdin = bytes.NewReader(bytes.ReplaceAll(mime.Bytes(), []byte("\r\n"), []byte("\n")))
	if err := command.Run(); err != nil {
		if ctx.Err() != nil {
			return emails.Result{}, ctx.Err()
		}
		return emails.Result{}, errors.New("sendmail: local delivery failed")
	}
	return emails.Result{Accepted: recipients, Rejected: []string{}, MessageID: id, Response: "Messages queued for delivery"}, nil
}
