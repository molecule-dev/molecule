package objectstorage

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

var digestSyntax = regexp.MustCompile("^[0-9a-f]{64}$")

func normalize(input projectarchive.Input, allowEmpty bool, cap int64) ([]part, int64, error) {
	minimum := 1
	if allowEmpty {
		minimum = 0
	}
	if input.MinParts != nil {
		minimum = *input.MinParts
	}
	if strings.TrimSpace(input.ProjectID) == "" || minimum < 0 || !allowEmpty && minimum == 0 || len(input.Parts) < minimum {
		return nil, 0, projectarchive.ErrInput
	}
	if len(input.Parts) >= maxMembers {
		return nil, 0, projectarchive.ErrTooLarge
	}
	seen := make(map[string]bool, len(input.Parts))
	exact := make(map[string]bool, len(input.Parts))
	parts := make([]part, 0, len(input.Parts))
	var size int64
	for _, member := range input.Parts {
		if !safePath(member.Path) {
			return nil, 0, projectarchive.ErrInput
		}
		key := collisionKey(member.Path)
		if seen[key] {
			return nil, 0, projectarchive.ErrInput
		}
		seen[key], exact[member.Path] = true, true
		size += int64(len(member.Content))
		if size > cap {
			return nil, 0, projectarchive.ErrTooLarge
		}
		mode := int64(0644)
		if member.Mode != nil {
			mode = int64(member.Mode.Perm())
		}
		member.Meta = maps.Clone(member.Meta)
		parts = append(parts, part{Part: member, mode: mode})
	}
	if fileAncestor(seen) {
		return nil, 0, projectarchive.ErrInput
	}
	for _, name := range input.RequiredPaths {
		if !exact[name] {
			return nil, 0, projectarchive.ErrInput
		}
	}
	sortParts(parts)
	return parts, size, nil
}

func fileAncestor(names map[string]bool) bool {
	for name := range names {
		for separator := strings.LastIndexByte(name, '/'); separator >= 0; separator = strings.LastIndexByte(name, '/') {
			name = name[:separator]
			if names[name] {
				return true
			}
		}
	}
	return false
}

func encodeArtifact(input projectarchive.Input, parts []part, size int64, now time.Time, maxArtifact, maxUncompressed int64) ([]byte, projectarchive.Manifest, error) {
	manifest := projectarchive.Manifest{
		FormatVersion: projectarchive.FormatVersion, ProjectID: input.ProjectID, CreatedAt: now.UTC().Format("2006-01-02T15:04:05.000Z"),
		Parts: projectarchive.PartsDigest{Count: len(parts), Bytes: size}, Entries: indexOf(parts),
	}
	if input.Metadata != nil {
		metadata := maps.Clone(input.Metadata)
		manifest.Metadata = &metadata
	}
	var err error
	manifest.Parts.SHA256, err = partsDigest(parts, manifest)
	if err != nil {
		return nil, manifest, err
	}
	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return nil, manifest, projectarchive.ErrArtifact
	}
	if len(data) > maxManifestBytes {
		return nil, manifest, projectarchive.ErrTooLarge
	}
	length := int64(3*blockSize + padded(len(data)))
	for _, member := range parts {
		length += int64(blockSize + padded(len(member.Content)))
	}
	if length > maxUncompressed {
		return nil, manifest, projectarchive.ErrTooLarge
	}
	var output bytes.Buffer
	writer := gzip.NewWriter(&boundedWriter{output: &output, remaining: maxArtifact})
	if err := writeTarEntry(writer, tarEntry{name: manifestName, mode: 0644, data: data}); err != nil {
		_ = writer.Close()
		return nil, manifest, err
	}
	for _, member := range parts {
		if err := writeTarEntry(writer, tarEntry{name: partPrefix + member.Path, mode: member.mode, data: member.Content}); err != nil {
			_ = writer.Close()
			return nil, manifest, err
		}
	}
	if _, err := writer.Write(zeros[:]); err != nil {
		_ = writer.Close()
		return nil, manifest, err
	}
	if err := writer.Close(); err != nil {
		return nil, manifest, err
	}
	return output.Bytes(), manifest, nil
}

type boundedWriter struct {
	output    io.Writer
	remaining int64
}

func (writer *boundedWriter) Write(data []byte) (int, error) {
	if int64(len(data)) > writer.remaining {
		return 0, projectarchive.ErrTooLarge
	}
	written, err := writer.output.Write(data)
	writer.remaining -= int64(written)
	return written, err
}

type decodedArchive struct {
	manifest projectarchive.Manifest
	parts    []part
}

func inspectArtifact(data []byte, maxArtifact, maxUncompressed int64, verification *projectarchive.Verification) (decodedArchive, error) {
	if int64(len(data)) > maxArtifact {
		return decodedArchive{}, projectarchive.ErrTooLarge
	}
	entries, err := decodeTar(data, maxUncompressed)
	if err != nil {
		return decodedArchive{}, err
	}
	var manifest projectarchive.Manifest
	var manifestFound bool
	parts := make([]part, 0, len(entries))
	names := map[string]bool{}
	var size int64
	for _, item := range entries {
		if item.name == manifestName && !item.directory {
			manifest, err = parseManifest(item.data)
			if err != nil {
				return decodedArchive{}, err
			}
			manifestFound = true
			continue
		}
		name, found := strings.CutPrefix(item.name, partPrefix)
		if item.directory && item.name == "parts" {
			continue
		}
		if !found || !safePath(name) {
			return decodedArchive{}, projectarchive.ErrArtifact
		}
		if item.directory {
			continue
		}
		names[collisionKey(name)] = true
		size += int64(len(item.data))
		parts = append(parts, part{
			Part: projectarchive.Part{Path: name, Content: item.data, Mode: modePtr(item.mode)}, mode: item.mode,
		})
	}
	if !manifestFound || fileAncestor(names) {
		return decodedArchive{}, projectarchive.ErrArtifact
	}
	verification.ManifestParsed = true
	verification.EntriesMatched = len(parts) == manifest.Parts.Count
	if !verification.EntriesMatched || size != manifest.Parts.Bytes || len(manifest.Entries) != len(parts) {
		return decodedArchive{}, projectarchive.ErrArtifact
	}
	sortParts(parts)
	slices.SortFunc(manifest.Entries, func(left, right projectarchive.Entry) int { return textOrder(left.Path, right.Path) })
	for i, entry := range manifest.Entries {
		if entry.Path != parts[i].Path || entry.Bytes != int64(len(parts[i].Content)) {
			return decodedArchive{}, projectarchive.ErrArtifact
		}
		parts[i].Kind = entry.Kind
		if entry.Meta != nil {
			parts[i].Meta = maps.Clone(*entry.Meta)
		}
	}
	computed, err := partsDigest(parts, manifest)
	if err != nil || computed != manifest.Parts.SHA256 {
		return decodedArchive{}, projectarchive.ErrArtifact
	}
	verification.DigestMatched = true
	return decodedArchive{manifest: manifest, parts: parts}, nil
}

func parseManifest(data []byte) (projectarchive.Manifest, error) {
	var manifest projectarchive.Manifest
	body, ok := closedObject(data, []string{"formatVersion", "projectId", "createdAt", "parts", "entries"}, "metadata")
	if !ok {
		return manifest, projectarchive.ErrArtifact
	}
	if _, ok := closedObject(body["parts"], []string{"count", "bytes", "sha256"}); !ok {
		return manifest, projectarchive.ErrArtifact
	}
	var rows []json.RawMessage
	if json.Unmarshal(body["entries"], &rows) != nil || len(rows) > maxMembers {
		return manifest, projectarchive.ErrArtifact
	}
	for _, row := range rows {
		if _, ok := closedObject(row, []string{"path", "bytes"}, "kind", "meta"); !ok {
			return manifest, projectarchive.ErrArtifact
		}
	}
	if err := json.Unmarshal(data, &manifest); err != nil || manifest.FormatVersion != projectarchive.FormatVersion ||
		strings.TrimSpace(manifest.ProjectID) == "" || manifest.Parts.Count < 0 || manifest.Parts.Bytes < 0 ||
		!digestSyntax.MatchString(manifest.Parts.SHA256) {
		return manifest, projectarchive.ErrArtifact
	}
	if _, err := time.Parse(time.RFC3339Nano, manifest.CreatedAt); err != nil {
		return manifest, projectarchive.ErrArtifact
	}
	return manifest, nil
}

func closedObject(data []byte, required []string, optional ...string) (map[string]json.RawMessage, bool) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	if opening, err := decoder.Token(); err != nil || opening != json.Delim('{') {
		return nil, false
	}
	object := make(map[string]json.RawMessage)
	for decoder.More() {
		key, err := decoder.Token()
		name, ok := key.(string)
		if err != nil || !ok || !slices.Contains(required, name) && !slices.Contains(optional, name) {
			return nil, false
		}
		if _, exists := object[name]; exists {
			return nil, false
		}
		var value json.RawMessage
		if decoder.Decode(&value) != nil || bytes.Equal(value, []byte("null")) {
			return nil, false
		}
		object[name] = value
	}
	if last, err := decoder.Token(); err != nil || last != json.Delim('}') {
		return nil, false
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, false
	}
	for _, id := range required {
		if _, exists := object[id]; !exists {
			return nil, false
		}
	}
	return object, true
}
