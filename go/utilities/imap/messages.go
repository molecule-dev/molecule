package imap

import (
	"bytes"
	"context"
	"io"
	"slices"
	"sort"
	"strings"
	"time"

	wire "github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	_ "github.com/emersion/go-message/charset"
	"github.com/emersion/go-message/mail"
)

const maxMessageBytes = 16 << 20

func (box *mailbox) ListMessages(ctx context.Context, options ListOptions) ([]MessageSummary, error) {
	result := []MessageSummary{}
	err := box.run(ctx, false, func() error {
		if options.Limit == 0 {
			options.Limit = 50
		}
		if options.Offset < 0 || options.Limit < 0 || options.Limit > 500 {
			return &Error{ProtocolError}
		}
		if err := box.selectFolder(options.Folder); err != nil {
			return err
		}
		criteria := &wire.SearchCriteria{Since: options.Since}
		if options.Search != "" {
			criteria.Text = []string{options.Search}
		}
		data, err := box.client.UIDSearch(criteria, nil).Wait()
		if err != nil {
			return err
		}
		ranges, _ := data.All.(wire.UIDSet)
		uids := uidPage(ranges, options.Offset, options.Limit)
		if len(uids) == 0 {
			return nil
		}
		options := &wire.FetchOptions{UID: true, Envelope: true, InternalDate: true, Flags: true,
			BodyStructure: &wire.FetchItemBodyStructure{Extended: true}}
		messages, err := box.client.Fetch(wire.UIDSetNum(uids...), options).Collect()
		if err != nil {
			return err
		}
		for _, message := range messages {
			if !slices.Contains(uids, message.UID) {
				continue
			}
			env := NormalizeEnvelope(message.Envelope, message.InternalDate)
			result = append(result, MessageSummary{UID: uint32(message.UID), From: env.From, To: env.To, Subject: env.Subject,
				Date: env.Date, Flags: NormalizeFlags(message.Flags), HasAttachments: DetectHasAttachments(message.BodyStructure)})
		}
		sort.Slice(result, func(i, j int) bool { return result[i].UID > result[j].UID })
		return nil
	})
	return result, err
}

// Walk ordered UID ranges without expanding large mailbox search results.
func uidPage(ranges wire.UIDSet, offset, limit int) []wire.UID {
	if limit <= 0 {
		return nil
	}
	sort.Slice(ranges, func(i, j int) bool { return ranges[i].Stop > ranges[j].Stop })
	result := make([]wire.UID, 0, limit)
	upper := uint64(1) << 32
	remainingOffset := uint64(offset)
	for _, messageRange := range ranges {
		start, end := uint64(messageRange.Start), min(uint64(messageRange.Stop), upper-1)
		if start == 0 || end < start {
			continue
		}
		upper = start
		width := end - start + 1
		if remainingOffset >= width {
			remainingOffset -= width
			continue
		}
		end -= remainingOffset
		remainingOffset = 0
		for uid := end; uid >= start; uid-- {
			result = append(result, wire.UID(uid))
			if len(result) == limit {
				return result
			}
		}
	}
	return result
}

// Envelope contains the portable identity fields of an IMAP message.
type Envelope struct {
	From    []Address `json:"from"`
	To      []Address `json:"to"`
	Cc      []Address `json:"cc"`
	Subject string    `json:"subject"`
	Date    time.Time `json:"date"`
}

// NormalizeEnvelope fills nullable driver fields and uses the internal date when absent.
func NormalizeEnvelope(env *wire.Envelope, date time.Time) Envelope {
	if env == nil {
		env = &wire.Envelope{}
	}
	if !env.Date.IsZero() {
		date = env.Date
	}
	return Envelope{From: NormalizeAddresses(env.From), To: NormalizeAddresses(env.To), Cc: NormalizeAddresses(env.Cc),
		Subject: NormalizeSubject(env.Subject), Date: NormalizeDate(date)}
}

// NormalizeAddresses copies usable mailbox addresses without empty group markers.
func NormalizeAddresses(items []wire.Address) []Address {
	result := make([]Address, 0, len(items))
	for _, entry := range items {
		if address := entry.Addr(); address != "" {
			result = append(result, Address{Name: strings.TrimSpace(entry.Name), Address: address})
		}
	}
	return result
}

// NormalizeSubject trims a title while keeping an empty title as an empty string.
func NormalizeSubject(subject string) string { return strings.TrimSpace(subject) }

// NormalizeDate renders the normalized UTC timestamp and maps missing dates to the epoch.
func NormalizeDate(date time.Time) time.Time {
	if date.IsZero() {
		return time.Unix(0, 0).UTC()
	}
	return date.UTC()
}

// NormalizeFlags copies the driver flags into a non-nil public list.
func NormalizeFlags(flags []wire.Flag) []string {
	result := make([]string, len(flags))
	for i, flag := range flags {
		result[i] = string(flag)
	}
	return result
}

func (box *mailbox) FetchMessage(ctx context.Context, uid uint32) (FullMessage, error) {
	var result FullMessage
	err := box.run(ctx, true, func() error {
		if uid == 0 {
			return &Error{MessageNotFound}
		}
		section := &wire.FetchItemBodySection{Peek: true, Partial: &wire.SectionPartial{Size: maxMessageBytes + 1}}
		command := box.client.Fetch(wire.UIDSetNum(wire.UID(uid)), &wire.FetchOptions{UID: true, Envelope: true,
			InternalDate: true, BodySection: []*wire.FetchItemBodySection{section}})
		var content []byte
		for item := command.Next(); item != nil; item = command.Next() {
			var messageUID wire.UID
			var env *wire.Envelope
			var date time.Time
			var raw []byte
			for value := item.Next(); value != nil; value = item.Next() {
				switch value := value.(type) {
				case imapclient.FetchItemDataUID:
					messageUID = value.UID
				case imapclient.FetchItemDataEnvelope:
					env = value.Envelope
				case imapclient.FetchItemDataInternalDate:
					date = value.Time
				case imapclient.FetchItemDataBodySection:
					if value.Literal != nil {
						var err error
						raw, err = io.ReadAll(io.LimitReader(value.Literal, maxMessageBytes+1))
						if err != nil || len(raw) > maxMessageBytes {
							box.closed = true
							box.conn.Close()
							command.Close()
							return &Error{ProtocolError}
						}
					}
				}
			}
			if messageUID == wire.UID(uid) {
				result.UID, content = uint32(messageUID), raw
				envelope := NormalizeEnvelope(env, date)
				result.From, result.To, result.Cc = envelope.From, envelope.To, envelope.Cc
				result.Subject, result.Date = envelope.Subject, envelope.Date
			}
		}
		if err := command.Close(); err != nil {
			return err
		}
		if result.UID == 0 || content == nil {
			return &Error{MessageNotFound}
		}
		return decodeMessage(content, &result)
	})
	return result, err
}

func decodeMessage(content []byte, result *FullMessage) error {
	reader, err := mail.CreateReader(bytes.NewReader(content))
	if err != nil {
		return err
	}
	defer reader.Close()
	result.Headers, result.Attachments = make(map[string]any), []Attachment{}
	for fields := reader.Header.Fields(); fields.Next(); {
		appendHeader(result.Headers, strings.ToLower(fields.Key()), fields.Value())
	}
	for {
		part, err := reader.NextPart()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		body, err := io.ReadAll(io.LimitReader(part.Body, maxMessageBytes+1))
		if err != nil || len(body) > maxMessageBytes {
			return &Error{ProtocolError}
		}
		var contentType, disposition, filename string
		switch header := part.Header.(type) {
		case *mail.InlineHeader:
			var typeParams, dispositionParams map[string]string
			contentType, typeParams, _ = header.ContentType()
			disposition, dispositionParams, _ = header.ContentDisposition()
			filename = dispositionParams["filename"]
			if filename == "" {
				filename = typeParams["name"]
			}
		case *mail.AttachmentHeader:
			contentType, _, _ = header.ContentType()
			disposition, _, _ = header.ContentDisposition()
			filename, _ = header.Filename()
		}
		contentType, disposition = strings.ToLower(contentType), strings.ToLower(disposition)
		media := BodyPart{Type: contentType, Disposition: disposition, Filename: filename, ContentID: contentID(part.Header.Get("Content-ID"))}
		if kind := ClassifyTextPart(media); kind != "" {
			text := string(body)
			if kind == "text" && result.Text == nil {
				result.Text = &text
			}
			if kind == "html" && result.HTML == nil {
				result.HTML = &text
			}
			continue
		}
		if !IsAttachmentPart(media) {
			continue
		}
		if contentType == "" {
			contentType = "application/octet-stream"
		}
		result.Attachments = append(result.Attachments, Attachment{ContentID: media.ContentID, Filename: filename,
			ContentType: contentType, Content: body, Size: len(body), Inline: disposition == "inline" || (disposition == "" && media.ContentID != "")})
	}
}

func (box *mailbox) MarkRead(ctx context.Context, uid uint32) error {
	return box.changeSeen(ctx, uid, wire.StoreFlagsAdd)
}

func (box *mailbox) MarkUnread(ctx context.Context, uid uint32) error {
	return box.changeSeen(ctx, uid, wire.StoreFlagsDel)
}

func (box *mailbox) changeSeen(ctx context.Context, uid uint32, op wire.StoreFlagsOp) error {
	return box.run(ctx, true, func() error {
		if uid == 0 {
			return &Error{MessageNotFound}
		}
		return box.client.Store(wire.UIDSetNum(wire.UID(uid)), &wire.StoreFlags{Op: op, Silent: true, Flags: []wire.Flag{wire.FlagSeen}}, nil).Close()
	})
}

func (box *mailbox) MoveMessage(ctx context.Context, uid uint32, folder string) error {
	return box.run(ctx, true, func() error {
		if uid == 0 {
			return &Error{MessageNotFound}
		}
		if folder == "" || strings.ContainsAny(folder, "\x00\r\n") {
			return &Error{FolderNotFound}
		}
		set := wire.UIDSetNum(wire.UID(uid))
		caps := box.client.Caps()
		if caps.Has(wire.CapMove) {
			_, err := box.client.Move(set, folder).Wait()
			return err
		}
		if !caps.Has(wire.CapUIDPlus) {
			return &Error{ProtocolError}
		}
		if _, err := box.client.Copy(set, folder).Wait(); err != nil {
			return err
		}
		return box.delete(set)
	})
}

func (box *mailbox) DeleteMessage(ctx context.Context, uid uint32) error {
	return box.run(ctx, true, func() error {
		if uid == 0 {
			return &Error{MessageNotFound}
		}
		if !box.client.Caps().Has(wire.CapUIDPlus) {
			return &Error{ProtocolError}
		}
		return box.delete(wire.UIDSetNum(wire.UID(uid)))
	})
}

func (box *mailbox) delete(set wire.UIDSet) error {
	flags := &wire.StoreFlags{Op: wire.StoreFlagsAdd, Silent: true, Flags: []wire.Flag{wire.FlagDeleted}}
	if err := box.client.Store(set, flags, nil).Close(); err != nil {
		return err
	}
	return box.client.UIDExpunge(set).Close()
}
