package aitools

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

var ErrFileWrite = errors.New("tool could not write the requested file")
var ErrFileSyntax = errors.New("project write would leave invalid Go syntax")

type WriteOptions struct {
	Path                            string `json:"path"`
	Content                         string `json:"content"`
	IntentionalRedactionPlaceholder bool   `json:"intentional_redaction_placeholder,omitempty"`
}

type Replacement struct {
	Old        *string `json:"old_string"`
	New        *string `json:"new_string"`
	ReplaceAll bool    `json:"replace_all,omitempty"`
}

type EditOptions struct {
	Replacement
	Path                            string        `json:"path"`
	Replacements                    []Replacement `json:"replacements,omitempty"`
	IntentionalRedactionPlaceholder bool          `json:"intentional_redaction_placeholder,omitempty"`
}

type WriteResult struct {
	Path       string   `json:"path"`
	OK         bool     `json:"ok"`
	Diff       FileDiff `json:"diff"`
	TotalLines int      `json:"totalLines"`
	Excerpt    string   `json:"excerpt,omitempty"`
}

type FileDiff struct {
	Type string `json:"type"`
	LineChanges
}

type EditResult struct {
	WriteResult
	ReplacementsApplied int    `json:"replacementsApplied"`
	AlreadyApplied      int    `json:"alreadyApplied,omitempty"`
	Note                string `json:"note,omitempty"`
	SkippedNote         string `json:"skippedNote,omitempty"`
}

func (p *Project) writeTools() []Tool {
	return []Tool{
		bind("write_file", "Create a file or replace its full text and return a bounded excerpt.",
			`{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"},"intentional_redaction_placeholder":{"type":"boolean"}},"required":["path","content"],"additionalProperties":false}`, p.Write),
		bind("edit_file", "Apply a single replacement or an ordered batch in one atomic file update.",
			`{"type":"object","properties":{"path":{"type":"string"},"old_string":{"type":"string"},"new_string":{"type":"string"},"replace_all":{"type":"boolean"},"replacements":{"type":"array","maxItems":25,"items":{"type":"object","properties":{"old_string":{"type":"string"},"new_string":{"type":"string"},"replace_all":{"type":"boolean"}},"required":["old_string","new_string"],"additionalProperties":false}},"intentional_redaction_placeholder":{"type":"boolean"}},"required":["path"],"additionalProperties":false}`, p.Edit),
	}
}

// Write atomically creates or replaces an application-authorized project file.
func (p *Project) Write(ctx context.Context, options WriteOptions) (WriteResult, error) {
	name, err := p.mutablePath(options.Path)
	if err != nil {
		return WriteResult{}, err
	}
	p.writeLock.Lock()
	defer p.writeLock.Unlock()
	before := ""
	_, statErr := p.root.Lstat(name)
	created := errors.Is(statErr, fs.ErrNotExist)
	if !created {
		before, err = p.read(ctx, name)
		if err != nil {
			return WriteResult{}, err
		}
	}
	if err := p.commitFile(ctx, name, before, options.Content, options.IntentionalRedactionPlaceholder); err != nil {
		return WriteResult{}, err
	}
	return p.writeResult(name, before, options.Content, renderSmallFile(p.mask(options.Content)), created), nil
}

// Edit applies all unambiguous replacements or leaves the original file intact.
func (p *Project) Edit(ctx context.Context, options EditOptions) (EditResult, error) {
	name, err := p.mutablePath(options.Path)
	if err != nil {
		return EditResult{}, err
	}
	replacements := options.Replacements
	if len(replacements) == 0 {
		replacements = []Replacement{options.Replacement}
	} else if options.Old != nil || options.New != nil || options.ReplaceAll || len(replacements) > maxBatch {
		return EditResult{}, fmt.Errorf("%w: select either one edit or a nonempty batch", ErrInput)
	}
	p.writeLock.Lock()
	defer p.writeLock.Unlock()
	before, err := p.read(ctx, name)
	if err != nil {
		return EditResult{}, err
	}
	content := before
	var spans []charSpan
	var result EditResult
	var skippedNotes []string
	identical := 0
	for index, replacement := range replacements {
		if replacement.Old != nil && replacement.New != nil && *replacement.Old == *replacement.New {
			identical++
		}
		next, replayed, skippedShape, err := replaceText(content, replacement)
		if err != nil {
			return EditResult{}, fmt.Errorf("replacement %d: %w", index+1, err)
		}
		if skippedShape != "" {
			if skippedShape == "removed" {
				skippedNotes = append(skippedNotes, fmt.Sprintf(
					"replacement %d was skipped, nothing was changed for it: its new_string is its old_string minus the trailing newline, so the only thing it changes is the line break between that text and the line after it — applying it would run the two lines together. To join two lines on purpose, include the next line in old_string.",
					index+1))
			} else {
				skippedNotes = append(skippedNotes, fmt.Sprintf(
					"replacement %d was skipped, nothing was changed for it: its new_string is its old_string plus a trailing newline, so the only thing it changes is the line break after that text — applying it would move the rest of that line down. To split a line on purpose, include the text that follows it in old_string.",
					index+1))
			}
			continue
		}
		if replayed {
			result.AlreadyApplied++
		} else {
			spans = addChangeSpan(spans, p.mask(content), p.mask(next))
			result.ReplacementsApplied++
		}
		content = next
	}
	if len(skippedNotes) > 0 {
		result.SkippedNote = strings.Join(skippedNotes, "\n")
	}
	if content == before {
		if result.SkippedNote != "" {
			result.Note = result.SkippedNote
		} else if result.AlreadyApplied > 0 {
			if result.AlreadyApplied == 1 {
				result.Note = "1 of these edits was already in the file (its new_string is there and its old_string is not) — nothing to do for it."
			} else {
				result.Note = fmt.Sprintf("%d of these edits were already in the file (its new_string is there and its old_string is not) — nothing to do for them.", result.AlreadyApplied)
			}
		} else if identical > 0 {
			if identical == 1 {
				result.Note = "Nothing changed: the replacement’s new_string is identical to old_string, so the file is exactly as it was. Write the text you want in new_string."
			} else {
				result.Note = fmt.Sprintf("Nothing changed: %d replacements’ new_string are identical to old_string, so the file is exactly as it was. Write the text you want in new_string.", identical)
			}
		} else {
			result.Note = "Nothing changed: the file is exactly as it was."
		}
	} else {
		if err := p.commitFile(ctx, name, before, content, options.IntentionalRedactionPlaceholder); err != nil {
			return EditResult{}, err
		}
	}
	result.WriteResult = p.writeResult(name, before, content, renderEditExcerpt(p.mask(content), spans), false)
	return result, nil
}

func boundaryNewlineOnly(oldText, newText string) string {
	oldBody := oldText
	if strings.HasSuffix(oldBody, "\r\n") {
		oldBody = oldBody[:len(oldBody)-2]
	} else if strings.HasSuffix(oldBody, "\n") {
		oldBody = oldBody[:len(oldBody)-1]
	}
	if newText != "" && oldBody != oldText && newText == oldBody {
		return "removed"
	}
	if !strings.HasSuffix(oldText, "\n") && newText == oldText+"\n" {
		return "added"
	}
	return ""
}

func replaceText(content string, replacement Replacement) (string, bool, string, error) {
	if replacement.Old == nil || replacement.New == nil || *replacement.Old == "" {
		return "", false, "", fmt.Errorf("%w: provide old_string and new_string", ErrInput)
	}
	old, updated := *replacement.Old, *replacement.New
	if len(old) > maxReadSize || len(updated) > maxReadSize {
		return "", false, "", fmt.Errorf("%w: replacement exceeds the file size limit", ErrInput)
	}
	count := strings.Count(content, old)
	if count == 0 && old != updated && wireLength(strings.TrimSpace(updated)) >= 20 && strings.Count(content, updated) == 1 {
		return content, true, "", nil
	}
	if count == 0 && !strings.Contains(old, `\n`) {
		if start, end, matched := findWhitespaceRun(content, old); matched {
			if len(content)-(end-start)+len(updated) > maxReadSize {
				return "", false, "", fmt.Errorf("%w: replacement exceeds the file size limit", ErrInput)
			}
			return content[:start] + updated + content[end:], false, "", nil
		}
	}
	if count == 0 || count > 1 && !replacement.ReplaceAll {
		return "", false, "", fmt.Errorf("%w: old_string matched %d times", ErrInput, count)
	}
	limit := 1
	if replacement.ReplaceAll {
		limit = count
	}
	if increase := len(updated) - len(old); increase > 0 && limit > (maxReadSize-len(content))/increase {
		return "", false, "", fmt.Errorf("%w: replacement exceeds the file size limit", ErrInput)
	}
	if count == 1 {
		at := strings.Index(content, old)
		if shape := boundaryNewlineOnly(old, updated); shape != "" {
			after := at + len(old)
			if after < len(content) && content[after] != '\n' {
				return content, false, shape, nil
			}
		}
		return content[:at] + updated + content[at+len(old):], false, "", nil
	}
	return strings.Replace(content, old, updated, limit), false, "", nil
}

func (p *Project) mutablePath(raw string) (string, error) {
	if !p.allowWrites {
		return "", ErrUnavailable
	}
	name, err := p.local(raw)
	if err != nil || name == "." {
		return "", ErrScope
	}
	return name, nil
}

func (p *Project) writeResult(name, before, content, excerpt string, created bool) WriteResult {
	kind := "modified"
	if created {
		kind = "created"
	} else if before == content {
		kind = "unchanged"
	}
	return WriteResult{
		Path: p.mask(filepath.Join(p.path, name)), OK: true,
		Diff: FileDiff{Type: kind, LineChanges: CountLineChanges(fileLines(before), fileLines(content))}, TotalLines: countFileLines(content),
		Excerpt: excerpt,
	}
}

func fileLines(text string) []string {
	if text == "" {
		return nil
	}
	return strings.Split(text, "\n")
}

func (p *Project) commitFile(ctx context.Context, name, before, content string, permitMask bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if len(content) > maxReadSize || !utf8.ValidString(content) || strings.IndexByte(content, 0) >= 0 {
		return ErrInput
	}
	if !permitMask && strings.Count(content, "[REDACTED]") > strings.Count(before, "[REDACTED]") {
		return fmt.Errorf("%w: new redaction placeholder requires explicit permission", ErrInput)
	}
	if filepath.Ext(name) == ".go" {
		if _, err := parser.ParseFile(token.NewFileSet(), "", content, parser.SkipObjectResolution); err != nil {
			return ErrFileSyntax
		}
	}
	parent, err := openWriteParent(p.root, filepath.Dir(name))
	if err != nil {
		return err
	}
	defer parent.Close()
	filename := filepath.Base(name)
	mode := fs.FileMode(0600)
	if existing, statErr := parent.Lstat(filename); statErr == nil {
		if !existing.Mode().IsRegular() {
			return ErrScope
		}
		mode = existing.Mode().Perm()
	} else if !errors.Is(statErr, fs.ErrNotExist) {
		return ErrFileWrite
	}
	tmpName := ".molecule-write-" + strings.ToLower(rand.Text())
	file, err := parent.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return ErrFileWrite
	}
	defer parent.Remove(tmpName)
	_, err = file.WriteString(content)
	if errors.Join(err, file.Chmod(mode), file.Close()) != nil {
		return ErrFileWrite
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := parent.Rename(tmpName, filename); err != nil {
		return ErrFileWrite
	}
	return nil
}

func openWriteParent(root *os.Root, directory string) (*os.Root, error) {
	current, err := root.OpenRoot(".")
	if err != nil {
		return nil, ErrFileWrite
	}
	if directory == "." {
		return current, nil
	}
	for _, part := range strings.Split(filepath.ToSlash(directory), "/") {
		info, err := current.Lstat(part)
		if errors.Is(err, fs.ErrNotExist) {
			if err = current.Mkdir(part, 0755); err == nil || errors.Is(err, fs.ErrExist) {
				info, err = current.Lstat(part)
			}
		}
		if err != nil || !info.IsDir() {
			current.Close()
			return nil, ErrScope
		}
		next, err := current.OpenRoot(part)
		current.Close()
		if err != nil {
			return nil, ErrScope
		}
		actual, err := next.Stat(".")
		if err != nil || !os.SameFile(info, actual) {
			next.Close()
			return nil, ErrScope
		}
		current = next
	}
	return current, nil
}
