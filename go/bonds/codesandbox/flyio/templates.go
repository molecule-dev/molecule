package flyio

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

const (
	templateSchemaVersion    = 1
	defaultTemplateURLExpiry = 15 * time.Minute
	defaultTransferTimeout   = 10 * time.Minute
	defaultLeaseTTL          = 30 * time.Minute
)

var validTemplateID = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._-]{0,110}$`)
var validCapturePath = regexp.MustCompile("^/[^\\x00'\"`$\\\\\\n\\r]*$")

type templateManifest struct {
	SchemaVersion int      `json:"schemaVersion"`
	ID            string   `json:"id"`
	ArchiveKey    string   `json:"archiveKey"`
	CapturePaths  []string `json:"capturePaths"`
	SizeBytes     int64    `json:"sizeBytes"`
	CreatedAt     string   `json:"createdAt"`
	Label         string   `json:"label,omitempty"`
}

func validateTemplateID(id string) error {
	if !validTemplateID.MatchString(id) {
		return fmt.Errorf("%w: invalid template id %q", codesandbox.ErrInput, id)
	}
	return nil
}

func validateCapturePaths(paths []string) error {
	if len(paths) == 0 {
		return fmt.Errorf("%w: capturePaths must be non-empty", codesandbox.ErrInput)
	}
	for _, p := range paths {
		if p == "" || !validCapturePath.MatchString(p) || strings.Contains(p, "..") {
			return fmt.Errorf("%w: invalid capture path %q", codesandbox.ErrInput, p)
		}
	}
	return nil
}

func manifestKey(store ObjectStore, templateID string) string {
	return store.Prefix() + "templates/" + templateID + "/manifest.json"
}

func archiveKey(store ObjectStore, templateID string) string {
	return store.Prefix() + "templates/" + templateID + "/archive.tar.gz"
}

func leasePrefix(store ObjectStore, templateID string) string {
	return store.Prefix() + "templates/" + templateID + "/leases/"
}

func leaseKey(store ObjectStore, templateID, leaseID string) string {
	return leasePrefix(store, templateID) + leaseID
}

func (p *Provider) requireTemplateStore() (ObjectStore, error) {
	if p.store == nil {
		return nil, fmt.Errorf("%w: Fly template object store is not configured", codesandbox.ErrUnsupported)
	}
	return p.store, nil
}

func (p *Provider) templateURLExpiry() time.Duration {
	if p.config.TemplateURLExpiry > 0 {
		return p.config.TemplateURLExpiry
	}
	return defaultTemplateURLExpiry
}

func (p *Provider) templateTransferTimeout() time.Duration {
	if p.config.TemplateTransferTimeout > 0 {
		return p.config.TemplateTransferTimeout
	}
	return defaultTransferTimeout
}

func (p *Provider) hasLiveRestoreLease(ctx context.Context, store ObjectStore, templateID string) (bool, error) {
	entries, err := store.List(ctx, leasePrefix(store, templateID))
	if err != nil {
		return true, err
	}
	cutoff := time.Now().UTC().Add(-defaultLeaseTTL)
	for _, item := range entries {
		if item.LastModified.IsZero() || item.LastModified.After(cutoff) {
			return true, nil
		}
	}
	return false, nil
}

func (p *Provider) acquireRestoreLease(ctx context.Context, store ObjectStore, templateID, leaseID string) (string, error) {
	key := leaseKey(store, templateID, leaseID)
	if err := store.PutText(ctx, key, time.Now().UTC().Format(time.RFC3339Nano), "text/plain"); err != nil {
		return "", err
	}
	return key, nil
}

func (p *Provider) releaseRestoreLease(ctx context.Context, store ObjectStore, key string) {
	if store == nil || key == "" {
		return
	}
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	_ = store.Remove(cleanup, []string{key})
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'"'"'`) + "'"
}

// CommitTemplate captures the requested paths from a Fly sandbox into the configured S3 store.
func (p *Provider) CommitTemplate(ctx context.Context, opts codesandbox.CommitTemplateOptions) (codesandbox.Template, error) {
	store, err := p.requireTemplateStore()
	if err != nil {
		return codesandbox.Template{}, err
	}
	if err := validateTemplateID(opts.TemplateID); err != nil {
		return codesandbox.Template{}, err
	}
	if err := validateCapturePaths(opts.CapturePaths); err != nil {
		return codesandbox.Template{}, err
	}
	box, desc, err := p.entry(ctx, opts.SandboxID)
	if err != nil {
		return codesandbox.Template{}, err
	}
	if desc.Status != codesandbox.Running {
		if err := box.Start(ctx); err != nil {
			return codesandbox.Template{}, err
		}
	}

	aKey := archiveKey(store, opts.TemplateID)
	mKey := manifestKey(store, opts.TemplateID)
	putURL, err := store.PresignPut(ctx, aKey, p.templateURLExpiry(), "application/gzip")
	if err != nil {
		return codesandbox.Template{}, err
	}

	relPaths := make([]string, 0, len(opts.CapturePaths))
	for _, cp := range opts.CapturePaths {
		relPaths = append(relPaths, shellQuote(strings.TrimPrefix(cp, "/")))
	}
	// Stream tar (stripping owner & setuid/setgid, excluding node_modules) directly to presigned PUT URL.
	captureCmd := fmt.Sprintf(
		`set -euo pipefail; tmp=$(mktemp /tmp/mol-tpl-XXXXXX.tar.gz); trap 'rm -f "$tmp"' EXIT; `+
			`tar -czf "$tmp" -C / --exclude='node_modules' --numeric-owner --owner=0 --group=0 --mode=a-s %s; `+
			`curl -fsS -X PUT -H 'Content-Type: application/gzip' --upload-file "$tmp" %s`,
		strings.Join(relPaths, " "),
		shellQuote(putURL),
	)
	res, err := box.Exec(ctx, captureCmd, codesandbox.ExecOptions{Timeout: p.templateTransferTimeout()})
	if err != nil {
		_ = store.Remove(context.WithoutCancel(ctx), []string{aKey})
		return codesandbox.Template{}, err
	}
	if res.ExitCode != 0 {
		_ = store.Remove(context.WithoutCancel(ctx), []string{aKey})
		return codesandbox.Template{}, fmt.Errorf("%w: template capture exited with %d", codesandbox.ErrUpstream, res.ExitCode)
	}

	head, err := store.Head(ctx, aKey)
	if err != nil || head == nil {
		_ = store.Remove(context.WithoutCancel(ctx), []string{aKey})
		if err != nil {
			return codesandbox.Template{}, err
		}
		return codesandbox.Template{}, fmt.Errorf("%w: uploaded template archive missing from store", codesandbox.ErrOutput)
	}

	now := time.Now().UTC()
	manifest := templateManifest{
		SchemaVersion: templateSchemaVersion,
		ID:            opts.TemplateID,
		ArchiveKey:    aKey,
		CapturePaths:  slices.Clone(opts.CapturePaths),
		SizeBytes:     head.SizeBytes,
		CreatedAt:     now.Format(time.RFC3339Nano),
		Label:         opts.Label,
	}
	encoded, err := json.Marshal(manifest)
	if err != nil {
		_ = store.Remove(context.WithoutCancel(ctx), []string{aKey})
		return codesandbox.Template{}, err
	}
	if err := store.PutText(ctx, mKey, string(encoded), "application/json"); err != nil {
		_ = store.Remove(context.WithoutCancel(ctx), []string{aKey})
		return codesandbox.Template{}, err
	}

	size := head.SizeBytes
	return codesandbox.Template{
		ID:        manifest.ID,
		Ref:       aKey,
		CreatedAt: now,
		SizeBytes: &size,
		Label:     manifest.Label,
		InUse:     false,
	}, nil
}

func (p *Provider) loadManifest(ctx context.Context, store ObjectStore, templateID string) (*templateManifest, error) {
	raw, err := store.GetText(ctx, manifestKey(store, templateID))
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var m templateManifest
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return nil, fmt.Errorf("%w: corrupt template manifest for %q", codesandbox.ErrOutput, templateID)
	}
	if m.SchemaVersion != templateSchemaVersion || m.ArchiveKey == "" {
		return nil, fmt.Errorf("%w: unsupported template manifest version for %q", codesandbox.ErrOutput, templateID)
	}
	return &m, nil
}

// GetTemplate returns a stored template by id, or (nil, nil) if absent.
func (p *Provider) GetTemplate(ctx context.Context, templateID string) (*codesandbox.Template, error) {
	store, err := p.requireTemplateStore()
	if err != nil {
		return nil, err
	}
	if err := validateTemplateID(templateID); err != nil {
		return nil, err
	}
	m, err := p.loadManifest(ctx, store, templateID)
	if err != nil || m == nil {
		return nil, err
	}
	inUse, _ := p.hasLiveRestoreLease(ctx, store, templateID)
	createdAt, _ := time.Parse(time.RFC3339Nano, m.CreatedAt)
	size := m.SizeBytes
	return &codesandbox.Template{
		ID:        m.ID,
		Ref:       m.ArchiveKey,
		CreatedAt: createdAt,
		SizeBytes: &size,
		Label:     m.Label,
		InUse:     inUse,
	}, nil
}

// ListTemplates enumerates stored templates matching the optional id prefix.
func (p *Provider) ListTemplates(ctx context.Context, prefix string) ([]codesandbox.Template, error) {
	store, err := p.requireTemplateStore()
	if err != nil {
		return nil, err
	}
	base := store.Prefix() + "templates/"
	items, err := store.List(ctx, base)
	if err != nil {
		return nil, err
	}
	var out []codesandbox.Template
	for _, item := range items {
		if !strings.HasSuffix(item.Key, "/manifest.json") {
			continue
		}
		rel := strings.TrimPrefix(item.Key, base)
		id := strings.TrimSuffix(rel, "/manifest.json")
		if id == "" || strings.Contains(id, "/") {
			continue
		}
		if prefix != "" && !strings.HasPrefix(id, prefix) {
			continue
		}
		tpl, err := p.GetTemplate(ctx, id)
		if err != nil {
			return nil, err
		}
		if tpl != nil {
			out = append(out, *tpl)
		}
	}
	slices.SortFunc(out, func(a, b codesandbox.Template) int { return strings.Compare(a.ID, b.ID) })
	return out, nil
}

// RemoveTemplate deletes a stored template unless a live restore lease is active.
func (p *Provider) RemoveTemplate(ctx context.Context, templateID string) error {
	store, err := p.requireTemplateStore()
	if err != nil {
		return err
	}
	if err := validateTemplateID(templateID); err != nil {
		return err
	}
	m, err := p.loadManifest(ctx, store, templateID)
	if err != nil {
		return err
	}
	if m == nil {
		return nil
	}
	inUse, err := p.hasLiveRestoreLease(ctx, store, templateID)
	if err != nil || inUse {
		return fmt.Errorf("%w: template %q has an active restore lease", codesandbox.ErrTemplateInUse, templateID)
	}
	return store.Remove(ctx, []string{manifestKey(store, templateID), m.ArchiveKey})
}

func (p *Provider) restoreTemplateIntoMachine(ctx context.Context, store ObjectStore, box *sandbox, m *templateManifest) error {
	getURL, err := store.PresignGet(ctx, m.ArchiveKey, p.templateURLExpiry())
	if err != nil {
		return err
	}
	selectors := make([]string, 0, len(m.CapturePaths))
	checkDirs := make([]string, 0, len(m.CapturePaths))
	for _, cp := range m.CapturePaths {
		selectors = append(selectors, shellQuote(strings.TrimPrefix(cp, "/")))
		checkDirs = append(checkDirs, shellQuote(cp))
	}
	// Restore with ownership/permission stripping + post-extract setuid sweep & verification (exit 91 on violation).
	restoreCmd := fmt.Sprintf(
		`set -euo pipefail; tmp=$(mktemp /tmp/mol-restore-XXXXXX.tar.gz); trap 'rm -f "$tmp"' EXIT; `+
			`curl -fsS -o "$tmp" %s; `+
			`tar -xzf "$tmp" -C / --no-same-owner --no-same-permissions %s; `+
			`for d in %s; do [ -e "$d" ] && find "$d" -type f -perm /6000 -exec chmod a-s {} + 2>/dev/null || true; done; `+
			`for d in %s; do if [ -e "$d" ] && [ -n "$(find "$d" -type f -perm /6000 -print -quit 2>/dev/null)" ]; then exit 91; fi; done`,
		shellQuote(getURL),
		strings.Join(selectors, " "),
		strings.Join(checkDirs, " "),
		strings.Join(checkDirs, " "),
	)
	res, err := box.Exec(ctx, restoreCmd, codesandbox.ExecOptions{Timeout: p.templateTransferTimeout()})
	if err != nil {
		return err
	}
	if res.ExitCode == 91 {
		return fmt.Errorf("%w: restored template retained privileged mode bits", codesandbox.ErrOutput)
	}
	if res.ExitCode != 0 {
		return fmt.Errorf("%w: template restore exited with %d", codesandbox.ErrUpstream, res.ExitCode)
	}
	return nil
}
