package imap

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"slices"
	"strconv"
	"strings"
	"time"

	wire "github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
)

const operationTimeout = 30 * time.Second

type mailbox struct {
	client *imapclient.Client
	conn   net.Conn
	gate   chan struct{}
	folder string
	closed bool
}

// Connect verifies TLS before submitting a password or an XOAUTH2 access token.
func Connect(ctx context.Context, config Config) (Client, error) {
	if strings.TrimSpace(config.Host) != config.Host || config.Host == "" || strings.ContainsAny(config.Host, "\x00\r\n /@") {
		return nil, &Error{ConnectionFailed}
	}
	credential := config.Auth
	if credential.User == "" || strings.ContainsAny(credential.User, "\x00\r\n\x01") ||
		(credential.Password == "") == (credential.AccessToken == "") || strings.ContainsAny(credential.AccessToken, "\x00\r\n\x01") {
		return nil, &Error{AuthFailed}
	}
	ctx, cancel := context.WithTimeout(ctx, operationTimeout)
	defer cancel()
	startTLS := config.STARTTLS || config.Port == 143
	port := config.Port
	if port == 0 {
		port = 993
		if startTLS {
			port = 143
		}
	}
	address := net.JoinHostPort(config.Host, strconv.Itoa(int(port)))
	settings := &tls.Config{}
	if config.TLS != nil {
		settings = config.TLS.Clone()
	}
	settings.ServerName = config.Host
	settings.MinVersion = max(settings.MinVersion, tls.VersionTLS12)
	settings.InsecureSkipVerify = false
	var dialer net.Dialer
	raw, err := dialer.DialContext(ctx, "tcp", address)
	if err != nil {
		return nil, safeError(ctx, err, ConnectionFailed)
	}
	keep := false
	defer func() {
		if !keep {
			raw.Close()
		}
	}()
	stop := context.AfterFunc(ctx, func() { raw.Close() })
	defer stop()
	var transport *imapclient.Client
	if startTLS {
		transport, err = imapclient.NewStartTLS(raw, &imapclient.Options{TLSConfig: settings})
	} else {
		secure := tls.Client(raw, settings)
		if err = secure.HandshakeContext(ctx); err == nil {
			transport = imapclient.New(secure, nil)
		}
	}
	if err != nil {
		return nil, safeError(ctx, err, ConnectionFailed)
	}
	if err = transport.WaitGreeting(); err != nil {
		return nil, safeError(ctx, err, ConnectionFailed)
	}
	if credential.AccessToken != "" {
		err = transport.Authenticate(oauth2{credential.User, credential.AccessToken})
	} else {
		err = transport.Login(credential.User, credential.Password).Wait()
	}
	if err != nil {
		var rejected *wire.Error
		if errors.As(err, &rejected) && rejected.Type == wire.StatusResponseTypeNo {
			return nil, &Error{AuthFailed}
		}
		return nil, safeError(ctx, err, ConnectionFailed)
	}
	if !stop() {
		return nil, ctx.Err()
	}
	keep = true
	return &mailbox{client: transport, conn: raw, gate: make(chan struct{}, 1)}, nil
}

type oauth2 struct{ user, token string }

func (auth oauth2) Start() (string, []byte, error) {
	return "XOAUTH2", []byte("user=" + auth.user + "\x01auth=Bearer " + auth.token + "\x01\x01"), nil
}

func (oauth2) Next([]byte) ([]byte, error) { return []byte{}, nil }

func (box *mailbox) run(ctx context.Context, requireFolder bool, fn func() error) error {
	ctx, cancel := context.WithTimeout(ctx, operationTimeout)
	defer cancel()
	select {
	case box.gate <- struct{}{}:
		defer func() { <-box.gate }()
	case <-ctx.Done():
		return ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if box.closed {
		return &Error{NotConnected}
	}
	if requireFolder && box.folder == "" {
		return &Error{NoFolderSelected}
	}
	stop := context.AfterFunc(ctx, func() { box.conn.Close() })
	err := fn()
	if !stop() {
		box.closed = true
		return ctx.Err()
	}
	return safeError(ctx, err, ProtocolError)
}

func safeError(ctx context.Context, err error, fallback ErrorCode) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err == nil {
		return nil
	}
	var public *Error
	if errors.As(err, &public) {
		return public
	}
	return &Error{fallback}
}

func (box *mailbox) ListFolders(ctx context.Context) ([]Folder, error) {
	result := []Folder{}
	err := box.run(ctx, false, func() error {
		caps := box.client.Caps()
		options := &wire.ListOptions{ReturnSubscribed: caps.Has(wire.CapListExtended), ReturnSpecialUse: caps.Has(wire.CapSpecialUse)}
		folders, err := box.client.List("", "*", options).Collect()
		if err != nil {
			return err
		}
		for _, data := range folders {
			result = append(result, NormalizeFolder(*data))
		}
		return nil
	})
	return result, err
}

// NormalizeFolder maps IMAP mailbox attributes and the hierarchy delimiter.
func NormalizeFolder(data wire.ListData) Folder {
	folder := Folder{Path: data.Mailbox, Name: data.Mailbox, Delimiter: "/"}
	if data.Delim != 0 {
		folder.Delimiter = string(data.Delim)
	}
	if index := strings.LastIndex(data.Mailbox, folder.Delimiter); index >= 0 {
		folder.Name = data.Mailbox[index+len(folder.Delimiter):]
	}
	folder.Subscribed = slices.Contains(data.Attrs, wire.MailboxAttrSubscribed)
	for _, attr := range data.Attrs {
		switch attr {
		case wire.MailboxAttrAll, wire.MailboxAttrArchive, wire.MailboxAttrDrafts, wire.MailboxAttrFlagged,
			wire.MailboxAttrJunk, wire.MailboxAttrSent, wire.MailboxAttrTrash:
			folder.SpecialUse = string(attr)
		}
	}
	if folder.SpecialUse == "" && strings.EqualFold(folder.Path, "INBOX") {
		folder.SpecialUse = `\Inbox`
	}
	return folder
}

func (box *mailbox) SelectFolder(ctx context.Context, name string) error {
	return box.run(ctx, false, func() error { return box.selectFolder(name) })
}

func (box *mailbox) selectFolder(name string) error {
	if name == "" || strings.ContainsAny(name, "\x00\r\n") {
		return &Error{FolderNotFound}
	}
	if box.folder == name {
		return nil
	}
	box.folder = ""
	if _, err := box.client.Select(name, nil).Wait(); err != nil {
		var status *wire.Error
		if errors.As(err, &status) && (status.Code == wire.ResponseCodeNonExistent || status.Code == wire.ResponseCodeTryCreate) {
			return &Error{FolderNotFound}
		}
		return err
	}
	box.folder = name
	return nil
}

func (box *mailbox) Disconnect(ctx context.Context) error {
	err := box.run(ctx, false, func() error {
		box.closed = true
		defer box.conn.Close()
		return box.client.Logout().Wait()
	})
	if errors.Is(err, &Error{NotConnected}) {
		return nil
	}
	return err
}
