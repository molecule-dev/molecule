package aitools

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const (
	MaxRetainedAttachmentBytes = 32 << 20
	MaxRetainedRunBytes        = 128 << 20
	maxArtifactIndexBytes      = 128 << 10
)

// PlaywrightArtifactRetention describes the stored copies of a report's attachments.
type PlaywrightArtifactRetention struct {
	Status             string `json:"status"`
	OmittedAttachments int    `json:"omittedAttachments"`
	Bytes              int64  `json:"bytes"`
	Directory          string `json:"directory,omitempty"`
}

type retainedArtifactIndex struct {
	Schema    int        `json:"schema"`
	Directory string     `json:"directory"`
	Files     [][]string `json:"files"`
}

// ReadPlaywrightRunReport reads, sanitizes and retains one report in the project.
func (p *Project) ReadPlaywrightRunReport(ctx context.Context, path string) PlaywrightRunReport {
	missing := PlaywrightRunReport{Path: path, Status: PlaywrightReportMissing, Reason: "the project report could not be read", Failures: []PlaywrightReportTest{}}
	if p == nil || p.root == nil || ctx.Err() != nil {
		return missing
	}
	local, err := p.local(path)
	if err != nil || local == "." {
		return missing
	}
	info, err := p.scopedInfo(local)
	if err != nil || !info.Mode().IsRegular() {
		return missing
	}
	file, err := p.root.Open(local)
	if err != nil {
		return missing
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return missing
	}
	// UTF-8 needs at most three bytes per UTF-16 code unit. The report
	// summarizer applies its character limit to the bytes read here.
	data, err := io.ReadAll(io.LimitReader(file, 3*maxPlaywrightReportChars+1))
	if err != nil || ctx.Err() != nil {
		return missing
	}
	report := SummarizePlaywrightReport(string(data), filepath.Join(p.path, local), p.mask)
	return p.RetainPlaywrightArtifacts(ctx, report)
}

// RetainPlaywrightArtifacts snapshots a report's regular attachments within
// the project and reuses an existing snapshot of the same report. The report's
// verdict and failure details are preserved when an attachment is unavailable.
func (p *Project) RetainPlaywrightArtifacts(ctx context.Context, report PlaywrightRunReport) PlaywrightRunReport {
	count := 0
	for _, failure := range report.Failures {
		count += len(failure.Attachments)
	}
	if count == 0 {
		return report
	}
	result := report
	result.Failures = slices.Clone(report.Failures)
	for i := range result.Failures {
		result.Failures[i].Attachments = []PlaywrightReportAttachment{}
	}
	result.ArtifactRetention = &PlaywrightArtifactRetention{Status: "unavailable", OmittedAttachments: count}
	if p == nil || p.root == nil || ctx.Err() != nil || len(report.Failures) > maxReportedFailures ||
		count > maxReportedFailures*maxReportedAttachments {
		return result
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	reportPath, err := p.local(report.Path)
	if err != nil || reportPath == "." {
		return result
	}
	if info, err := p.scopedInfo(filepath.Dir(reportPath)); err != nil || !info.IsDir() {
		return result
	}
	encoded, err := json.Marshal(report)
	if err != nil {
		return result
	}
	digest := sha256.Sum256(encoded)
	prefix := reportPath + ".attachments-"
	indexPath := prefix + "go-" + hex.EncodeToString(digest[:]) + ".json"
	if index, ok := p.readRetainedArtifactIndex(indexPath); ok {
		return p.attachRetainedArtifacts(result, report, prefix, index)
	}
	index := retainedArtifactIndex{Schema: 1, Directory: prefix + uuid.New(), Files: make([][]string, len(report.Failures))}
	if err := p.root.Mkdir(index.Directory, 0700); err != nil {
		return result
	}
	published := false
	defer func() {
		if !published {
			_ = p.root.RemoveAll(index.Directory)
		}
	}()
	left := int64(MaxRetainedRunBytes)
	for i, failure := range report.Failures {
		index.Files[i] = make([]string, len(failure.Attachments))
		folder := strconv.Itoa(i)
		if len(failure.Attachments) != 0 && p.root.Mkdir(filepath.Join(index.Directory, folder), 0700) != nil {
			return result
		}
		usedNames := make(map[string]bool, len(failure.Attachments))
		for j, attachment := range failure.Attachments {
			if ctx.Err() != nil {
				return result
			}
			name := retainedArtifactName(attachment.Path)
			if usedNames[name] {
				name = strconv.Itoa(j) + "-" + name
			}
			file := filepath.Join(folder, name)
			if used, ok := p.copyArtifact(ctx, attachment.Path, filepath.Join(index.Directory, file), left); ok {
				left -= used
				index.Files[i][j] = file
				usedNames[name] = true
			}
		}
	}
	indexFile := filepath.Join(index.Directory, "index.json")
	record, err := json.Marshal(index)
	if err != nil || p.root.WriteFile(indexFile, record, 0600) != nil || ctx.Err() != nil {
		return result
	}
	if err := p.root.Link(indexFile, indexPath); err != nil {
		if errors.Is(err, fs.ErrExist) {
			if winner, ok := p.readRetainedArtifactIndex(indexPath); ok {
				return p.attachRetainedArtifacts(result, report, prefix, winner)
			}
		}
		return result
	}
	published = true
	return p.attachRetainedArtifacts(result, report, prefix, index)
}

func retainedArtifactName(path string) string {
	name := filepath.Base(path)
	if len(name) > 100 {
		digest := sha256.Sum256([]byte(name))
		ext := filepath.Ext(name)
		ext = ext[:min(len(ext), 12)]
		for !utf8.ValidString(ext) {
			ext = ext[:len(ext)-1]
		}
		name = hex.EncodeToString(digest[:8]) + ext
	}
	return name
}

func (p *Project) readRetainedArtifactIndex(name string) (retainedArtifactIndex, bool) {
	var index retainedArtifactIndex
	info, err := p.scopedInfo(name)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxArtifactIndexBytes {
		return index, false
	}
	file, err := p.root.Open(name)
	if err != nil {
		return index, false
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxArtifactIndexBytes+1))
	if err != nil || len(data) > maxArtifactIndexBytes || json.Unmarshal(data, &index) != nil || index.Schema != 1 {
		return retainedArtifactIndex{}, false
	}
	return index, true
}

func (p *Project) attachRetainedArtifacts(result, original PlaywrightRunReport, prefix string, index retainedArtifactIndex) PlaywrightRunReport {
	if !strings.HasPrefix(index.Directory, prefix) || !uuid.Valid(strings.TrimPrefix(index.Directory, prefix)) ||
		len(index.Files) != len(original.Failures) {
		return result
	}
	for i, files := range index.Files {
		if len(files) != len(original.Failures[i].Attachments) {
			return result
		}
	}
	retention := result.ArtifactRetention
	retention.Directory = filepath.Join(p.path, index.Directory)
	for i, files := range index.Files {
		for j, file := range files {
			attachment := original.Failures[i].Attachments[j]
			name := retainedArtifactName(attachment.Path)
			folder := strconv.Itoa(i)
			if file != filepath.Join(folder, name) && file != filepath.Join(folder, strconv.Itoa(j)+"-"+name) {
				continue
			}
			local := filepath.Join(index.Directory, file)
			info, err := p.scopedInfo(local)
			if err != nil || !info.Mode().IsRegular() || info.Size() > MaxRetainedAttachmentBytes ||
				info.Size() > MaxRetainedRunBytes-retention.Bytes {
				continue
			}
			attachment.Path = filepath.Join(p.path, local)
			result.Failures[i].Attachments = append(result.Failures[i].Attachments, attachment)
			retention.Bytes += info.Size()
			retention.OmittedAttachments--
		}
	}
	retention.Status = "retained"
	if retention.OmittedAttachments != 0 {
		retention.Status = "partial"
	}
	return result
}

func (p *Project) copyArtifact(ctx context.Context, source, destination string, remaining int64) (int64, bool) {
	if !filepath.IsAbs(source) {
		return 0, false
	}
	name, err := p.local(source)
	if err != nil {
		return 0, false
	}
	info, err := p.scopedInfo(name)
	if err != nil || !info.Mode().IsRegular() || info.Size() > min(remaining, MaxRetainedAttachmentBytes) {
		return 0, false
	}
	file, err := p.root.Open(name)
	if err != nil {
		return 0, false
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return 0, false
	}
	copied, err := p.root.OpenFile(destination, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0400)
	if err != nil {
		return 0, false
	}
	size, err := io.Copy(copied, io.LimitReader(file, info.Size()+1))
	closeErr := copied.Close()
	after, statErr := p.scopedInfo(name)
	if err == nil && closeErr == nil && statErr == nil && ctx.Err() == nil && os.SameFile(info, after) &&
		size == info.Size() && after.Size() == size && after.ModTime().Equal(info.ModTime()) &&
		p.root.Chtimes(destination, time.Now(), info.ModTime()) == nil {
		return size, true
	}
	_ = p.root.Remove(destination)
	return 0, false
}
