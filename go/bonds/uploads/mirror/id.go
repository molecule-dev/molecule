package mirror

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"unicode/utf8"
)

const IDPrefix = "mir1."
const maxTargets = 16

var ErrInvalidID = errors.New("uploads mirror: mirror ID is invalid")
var targetName = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)

type Copy struct {
	Target string `json:"target"`
	ID     string `json:"id"`
}

func validID(id string) bool {
	return id != "" && len(id) <= 4096 && utf8.ValidString(id) && !strings.ContainsAny(id, "\x00\r\n")
}

func validCopies(copies []Copy) bool {
	if len(copies) == 0 || len(copies) > maxTargets {
		return false
	}
	seen := make(map[string]bool, len(copies))
	for _, copy := range copies {
		if !targetName.MatchString(copy.Target) || !validID(copy.ID) || seen[copy.Target] {
			return false
		}
		seen[copy.Target] = true
	}
	return true
}

func EncodeID(copies []Copy) (string, error) {
	if !validCopies(copies) {
		return "", ErrInvalidID
	}
	entries := make([][2]string, len(copies))
	for i, copy := range copies {
		entries[i] = [2]string{copy.Target, copy.ID}
	}
	var output bytes.Buffer
	encoder := json.NewEncoder(&output)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(entries); err != nil {
		return "", ErrInvalidID
	}
	return IDPrefix + base64.RawURLEncoding.EncodeToString(bytes.TrimSuffix(output.Bytes(), []byte{'\n'})), nil
}

func ParseID(id string) ([]Copy, bool) {
	body, ok := strings.CutPrefix(id, IDPrefix)
	if !ok || body == "" || len(body) > base64.RawURLEncoding.EncodedLen(maxTargets*32_768) || strings.ContainsAny(body, "\r\n") {
		return nil, false
	}
	wire, err := base64.RawURLEncoding.Strict().DecodeString(body)
	if err != nil || !utf8.Valid(wire) {
		return nil, false
	}
	var entries [][]string
	if json.Unmarshal(wire, &entries) != nil || len(entries) > maxTargets {
		return nil, false
	}
	copies := make([]Copy, len(entries))
	for i, entry := range entries {
		if len(entry) != 2 {
			return nil, false
		}
		copies[i] = Copy{Target: entry[0], ID: entry[1]}
	}
	if !validCopies(copies) {
		return nil, false
	}
	return copies, true
}

func IsMirrorID(id string) bool {
	_, ok := ParseID(id)
	return ok
}
