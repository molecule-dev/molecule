package imap

import (
	"regexp"
	"strconv"
	"strings"

	wire "github.com/emersion/go-imap/v2"
)

var headerLine = regexp.MustCompile(`^([!-9;-~]+):[\t ]?(.*)$`)

// ParseHeaders unfolds a bounded RFC 822 header block and preserves repeated headers.
func ParseHeaders(raw []byte) map[string]any {
	result := make(map[string]any)
	if len(raw) > maxMessageBytes {
		return result
	}
	var name string
	var value strings.Builder
	for line := range strings.SplitSeq(strings.ToValidUTF8(string(raw), "\uFFFD"), "\n") {
		line = strings.TrimSuffix(line, "\r")
		if len(line) > 0 && (line[0] == ' ' || line[0] == '\t') {
			if name != "" {
				value.WriteByte(' ')
				value.WriteString(strings.TrimLeft(line, " \t"))
			}
			continue
		}
		if name != "" {
			appendHeader(result, name, value.String())
		}
		if line == "" {
			return result
		}
		name = ""
		value.Reset()
		if parts := headerLine.FindStringSubmatch(line); parts != nil {
			name = strings.ToLower(parts[1])
			value.WriteString(parts[2])
		}
	}
	if name != "" {
		appendHeader(result, name, value.String())
	}
	return result
}

func appendHeader(headers map[string]any, name, value string) {
	switch old := headers[name].(type) {
	case string:
		headers[name] = []string{old, value}
	case []string:
		headers[name] = append(old, value)
	default:
		headers[name] = value
	}
}

// BodyPart holds one addressable leaf from an IMAP BODYSTRUCTURE response.
type BodyPart struct {
	Part        string `json:"part"`
	Type        string `json:"type"`
	Encoding    string `json:"encoding,omitempty"`
	Filename    string `json:"filename,omitempty"`
	ContentID   string `json:"contentId,omitempty"`
	Disposition string `json:"disposition,omitempty"`
	Inline      bool   `json:"inline"`
	Size        uint32 `json:"size"`
}

// FlattenBodyStructure enumerates leaf parts in IMAP part-number order.
func FlattenBodyStructure(structure wire.BodyStructure) []BodyPart {
	parts := []BodyPart{}
	var walk func(wire.BodyStructure, string, int)
	walk = func(node wire.BodyStructure, prefix string, depth int) {
		if depth > 64 || len(parts) >= 4096 {
			return
		}
		switch item := node.(type) {
		case *wire.BodyStructureSinglePart:
			if item == nil {
				return
			}
			if prefix == "" {
				prefix = "1"
			}
			disposition := ""
			if info := item.Disposition(); info != nil {
				disposition = strings.ToLower(info.Value)
			}
			part := BodyPart{Part: prefix, Type: item.MediaType(), Encoding: item.Encoding, Filename: item.Filename(),
				Disposition: disposition, ContentID: contentID(item.ID), Size: item.Size}
			if item.Type == "" || item.Subtype == "" {
				part.Type = "application/octet-stream"
			}
			part.Inline = disposition == "inline" || (disposition == "" && part.ContentID != "")
			parts = append(parts, part)
		case *wire.BodyStructureMultiPart:
			if item == nil {
				return
			}
			if prefix != "" {
				prefix += "."
			}
			for index, child := range item.Children {
				walk(child, prefix+strconv.Itoa(index+1), depth+1)
			}
		}
	}
	walk(structure, "", 0)
	return parts
}

// ClassifyTextPart identifies display body content. Named files are attachments.
func ClassifyTextPart(part BodyPart) string {
	if part.Disposition == "attachment" || part.Filename != "" {
		return ""
	}
	switch part.Type {
	case "text/plain":
		return "text"
	case "text/html":
		return "html"
	default:
		return ""
	}
}

// IsAttachmentPart includes inline parts referenced by Content-ID.
func IsAttachmentPart(part BodyPart) bool {
	return part.Disposition == "attachment" || part.Filename != "" || part.ContentID != ""
}

// DetectHasAttachments reports user-visible attachments, excluding inline media.
func DetectHasAttachments(structure wire.BodyStructure) bool {
	for _, part := range FlattenBodyStructure(structure) {
		if part.Disposition == "attachment" || (part.Disposition != "inline" && part.Filename != "") {
			return true
		}
	}
	return false
}

func contentID(value string) string {
	value = strings.TrimSpace(value)
	if strings.HasPrefix(value, "<") && strings.HasSuffix(value, ">") {
		return value[1 : len(value)-1]
	}
	return value
}
