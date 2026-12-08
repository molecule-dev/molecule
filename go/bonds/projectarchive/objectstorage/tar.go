package objectstorage

import (
	"bytes"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/projectarchive"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
	"golang.org/x/text/unicode/norm"
)

const blockSize = 512
const manifestName = "manifest.json"
const partPrefix = "parts/"
const maxManifestBytes = 32 << 20
const maxMembers = 100000

var zeros [blockSize * 2]byte

type tarEntry struct {
	name      string
	mode      int64
	data      []byte
	directory bool
}

func safePath(name string) bool {
	if name == "" || len(name) > 256 || !utf8.ValidString(name) || strings.ContainsAny(name, "\\\x00") ||
		len(name) > 1 && name[1] == ':' && (name[0] >= 'a' && name[0] <= 'z' || name[0] >= 'A' && name[0] <= 'Z') {
		return false
	}
	for piece := range strings.SplitSeq(name, "/") {
		if piece == "" || piece == "." || piece == ".." || strings.TrimSpace(piece) != piece {
			return false
		}
	}
	return true
}

func collisionKey(name string) string {
	return cases.Lower(language.Und).String(norm.NFC.String(name))
}

func tarNames(name string) (string, string, bool) {
	if len(name) <= 100 {
		return name, "", true
	}
	for i := len(name) - 1; i >= 0; i-- {
		if name[i] == '/' && i <= 155 && len(name)-i-1 <= 100 {
			return name[i+1:], name[:i], true
		}
	}
	return "", "", false
}

func writeTarEntry(target io.Writer, item tarEntry) error {
	name, prefix, ok := tarNames(item.name)
	if !ok || !safePath(item.name) {
		return projectarchive.ErrInput
	}
	var header [blockSize]byte
	copy(header[:100], name)
	numeric := []struct {
		start, end int
		value      int64
	}{{100, 108, item.mode}, {108, 116, 0}, {116, 124, 0},
		{124, 136, int64(len(item.data))}, {136, 148, 0}, {329, 337, 0}, {337, 345, 0}}
	for _, field := range numeric {
		digits := strconv.FormatInt(field.value, 8)
		width := field.end - field.start - 1
		if len(digits) > width {
			return projectarchive.ErrTooLarge
		}
		copy(header[field.start:field.end], strings.Repeat("0", width-len(digits))+digits)
	}
	copy(header[148:156], "        ")
	header[156] = '0'
	copy(header[257:265], "ustar\x0000")
	copy(header[345:500], prefix)
	checksum, _ := tarChecksum(header[:])
	copy(header[148:156], fmt.Sprintf("%06o\x00 ", checksum))
	for _, chunk := range [][]byte{header[:], item.data, zeros[:padded(len(item.data))-len(item.data)]} {
		if _, err := target.Write(chunk); err != nil {
			return err
		}
	}
	return nil
}

func padded(length int) int { return (length + blockSize - 1) &^ (blockSize - 1) }

func tarChecksum(header []byte) (unsigned, signed int64) {
	for i, value := range header {
		if i >= 148 && i < 156 {
			value = ' '
		}
		unsigned += int64(value)
		signed += int64(int8(value))
	}
	return unsigned, signed
}

func octal(field []byte) (int64, error) {
	text := strings.Trim(string(field), " \x00")
	if text == "" {
		return 0, nil
	}
	for _, ch := range text {
		if ch < '0' || ch > '7' {
			return 0, projectarchive.ErrArtifact
		}
	}
	number, err := strconv.ParseInt(text, 8, 64)
	if err != nil {
		return 0, projectarchive.ErrArtifact
	}
	return number, nil
}

func readTarHeader(header []byte) (tarEntry, int64, error) {
	if !bytes.Equal(header[257:263], []byte("ustar\x00")) {
		return tarEntry{}, 0, projectarchive.ErrArtifact
	}
	checksum, err := octal(header[148:156])
	unsigned, signed := tarChecksum(header)
	if err != nil || checksum != unsigned && checksum != signed {
		return tarEntry{}, 0, projectarchive.ErrArtifact
	}
	name := string(bytes.SplitN(header[:100], []byte{0}, 2)[0])
	if prefix := bytes.SplitN(header[345:500], []byte{0}, 2)[0]; len(prefix) > 0 {
		name = string(prefix) + "/" + name
	}
	directory := header[156] == '5'
	if !directory && header[156] != '0' && header[156] != 0 {
		return tarEntry{}, 0, projectarchive.ErrArtifact
	}
	if directory {
		name = strings.TrimSuffix(name, "/")
	}
	size, err := octal(header[124:136])
	mode, modeErr := octal(header[100:108])
	if err != nil || modeErr != nil || !safePath(name) || directory && size != 0 {
		return tarEntry{}, 0, projectarchive.ErrArtifact
	}
	return tarEntry{name: name, mode: mode & 0777, directory: directory}, size, nil
}

func decodeTar(artifact []byte, maxUncompressed int64) ([]tarEntry, error) {
	raw := bytes.NewReader(artifact)
	compressed, err := gzip.NewReader(raw)
	if err != nil {
		return nil, projectarchive.ErrArtifact
	}
	defer compressed.Close()
	compressed.Multistream(false)
	input := &io.LimitedReader{R: compressed, N: maxUncompressed + 1}
	seen := map[string]bool{}
	entries := make([]tarEntry, 0)
	var block [blockSize]byte
	for {
		if _, err := io.ReadFull(input, block[:]); err != nil {
			return nil, readFailure(input)
		}
		if input.N <= 0 {
			return nil, projectarchive.ErrTooLarge
		}
		if bytes.Equal(block[:], zeros[:blockSize]) {
			if _, err := io.ReadFull(input, block[:]); err != nil || !bytes.Equal(block[:], zeros[:blockSize]) {
				return nil, readFailure(input)
			}
			if err := verifyTarEnd(input, raw); err != nil {
				return nil, err
			}
			return entries, nil
		}
		item, size, err := readTarHeader(block[:])
		if err != nil {
			return nil, err
		}
		if size >= input.N || len(entries) >= maxMembers || item.name == manifestName && size > maxManifestBytes {
			return nil, projectarchive.ErrTooLarge
		}
		key := collisionKey(item.name)
		if seen[key] {
			return nil, projectarchive.ErrArtifact
		}
		seen[key] = true
		item.data = make([]byte, int(size))
		if _, err := io.ReadFull(input, item.data); err != nil {
			return nil, readFailure(input)
		}
		padding := padded(len(item.data)) - len(item.data)
		if _, err := io.ReadFull(input, block[:padding]); err != nil {
			return nil, readFailure(input)
		}
		entries = append(entries, item)
	}
}

func readFailure(input *io.LimitedReader) error {
	if input.N <= 0 {
		return projectarchive.ErrTooLarge
	}
	return projectarchive.ErrArtifact
}

func verifyTarEnd(input *io.LimitedReader, raw *bytes.Reader) error {
	var block [blockSize]byte
	for {
		n, err := input.Read(block[:])
		if input.N <= 0 {
			return projectarchive.ErrTooLarge
		}
		if !bytes.Equal(block[:n], zeros[:n]) || err != nil && !errors.Is(err, io.EOF) {
			return projectarchive.ErrArtifact
		}
		if err == io.EOF {
			if raw.Len() != 0 {
				return projectarchive.ErrArtifact
			}
			return nil
		}
	}
}

func modePtr(mode int64) *fs.FileMode {
	value := fs.FileMode(mode) & fs.ModePerm
	return &value
}
