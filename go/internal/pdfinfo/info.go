package pdfinfo

import (
	"bytes"
	"context"
	"regexp"
	"strings"
	"time"

	reader "github.com/ledongthuc/pdf"

	"github.com/molecule-dev/molecule/go/core/pdf"
)

func Read(ctx context.Context, document []byte, maxBytes int) (metadata pdf.Metadata, err error) {
	if err := ctx.Err(); err != nil {
		return pdf.Metadata{}, err
	}
	if len(document) == 0 || len(document) > maxBytes {
		return pdf.Metadata{}, pdf.ErrDocument
	}
	defer func() {
		if recover() != nil {
			metadata, err = pdf.Metadata{}, pdf.ErrDocument
		}
	}()
	parsed, err := reader.NewReader(bytes.NewReader(document), int64(len(document)))
	if err != nil {
		return pdf.Metadata{}, pdf.ErrDocument
	}
	count := parsed.NumPage()
	if count < 1 {
		return pdf.Metadata{}, pdf.ErrDocument
	}
	if err := ctx.Err(); err != nil {
		return pdf.Metadata{}, err
	}
	info := parsed.Trailer().Key("Info")
	return pdf.Metadata{
		PageCount: count,
		Title:     info.Key("Title").Text(), Author: info.Key("Author").Text(),
		Subject: info.Key("Subject").Text(), Creator: info.Key("Creator").Text(),
		CreationDate: date(info.Key("CreationDate").Text()), ModificationDate: date(info.Key("ModDate").Text()),
	}, nil
}

var dateSyntax = regexp.MustCompile(`^([0-9]{4}(?:[0-9]{2}){0,5})(Z|[+-][0-9]{2}(?:'?[0-9]{2}'?)?)?$`)

func date(raw string) *time.Time {
	parts := dateSyntax.FindStringSubmatch(strings.TrimPrefix(raw, "D:"))
	if parts == nil {
		return nil
	}
	digits := parts[1] + "0101000000"[len(parts[1])-4:]
	zone := strings.ReplaceAll(parts[2], "'", "")
	if len(zone) == 3 {
		zone += "00"
	}
	if zone == "" || zone == "Z" {
		zone = "+0000"
	}
	parsed, err := time.Parse("20060102150405-0700", digits+zone)
	if err != nil {
		return nil
	}
	value := parsed.UTC()
	return &value
}
