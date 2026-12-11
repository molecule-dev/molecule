package objectstorage

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

type part struct {
	projectarchive.Part
	mode int64
}

func textOrder(left, right string) int {
	return slices.Compare(utf16.Encode([]rune(left)), utf16.Encode([]rune(right)))
}

func sortParts(parts []part) {
	slices.SortFunc(parts, func(left, right part) int { return textOrder(left.Path, right.Path) })
}

func indexOf(parts []part) []projectarchive.Entry {
	index := make([]projectarchive.Entry, 0, len(parts))
	for _, member := range parts {
		var metadata *map[string]string
		if member.Meta != nil {
			copied := maps.Clone(member.Meta)
			metadata = &copied
		}
		index = append(index, projectarchive.Entry{Path: member.Path, Bytes: int64(len(member.Content)), Kind: member.Kind, Meta: metadata})
	}
	return index
}

func metadataPairs(metadata *map[string]string) any {
	if metadata == nil {
		return nil
	}
	keys := slices.Collect(maps.Keys(*metadata))
	slices.SortFunc(keys, textOrder)
	result := make([][2]string, 0, len(keys))
	for _, key := range keys {
		result = append(result, [2]string{key, (*metadata)[key]})
	}
	return result
}

func partsDigest(parts []part, manifest projectarchive.Manifest) (string, error) {
	h := sha256.New()
	for _, member := range parts {
		_, _ = fmt.Fprintf(h, "%s\x00%o\x00%d\x00", member.Path, member.mode, len(member.Content))
		_, _ = h.Write(member.Content)
		_, _ = h.Write([]byte{0})
	}
	index := make([][4]any, 0, len(manifest.Entries))
	for _, entry := range manifest.Entries {
		index = append(index, [4]any{entry.Path, entry.Bytes, entry.Kind, metadataPairs(entry.Meta)})
	}
	header := [6]any{
		manifest.FormatVersion, manifest.ProjectID, manifest.CreatedAt, manifest.Parts.Count, manifest.Parts.Bytes, metadataPairs(manifest.Metadata),
	}
	for _, section := range []struct {
		name  string
		value any
	}{{"manifest-entries", index}, {"manifest-header", header}} {
		data, err := canonicalJSON(section.value)
		if err != nil {
			return "", err
		}
		_, _ = fmt.Fprintf(h, "\x00%s\x00%d\x00", section.name, len(data))
		_, _ = h.Write(data)
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func canonicalJSON(value any) ([]byte, error) {
	var output bytes.Buffer
	encoder := json.NewEncoder(&output)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, projectarchive.ErrArtifact
	}
	// JSON.stringify emits U+2028 and U+2029 literally. Keep escaped
	// backslashes intact so a string containing "\u2028" stays six bytes.
	serialized := bytes.TrimSuffix(output.Bytes(), []byte{'\n'})
	if !bytes.Contains(serialized, []byte("\\u202")) {
		return serialized, nil
	}
	var compatible strings.Builder
	for i := 0; i < len(serialized); i++ {
		if serialized[i] != '\\' {
			compatible.WriteByte(serialized[i])
			continue
		}
		if i+6 <= len(serialized) {
			switch string(serialized[i : i+6]) {
			case "\\u2028":
				compatible.WriteRune('\u2028')
				i += 5
				continue
			case "\\u2029":
				compatible.WriteRune('\u2029')
				i += 5
				continue
			}
		}
		compatible.WriteByte(serialized[i])
		if i+1 < len(serialized) {
			i++
			compatible.WriteByte(serialized[i])
		}
	}
	return []byte(compatible.String()), nil
}
