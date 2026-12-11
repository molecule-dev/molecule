package e2b

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

var _ codesandbox.TemplateProvider = (*Provider)(nil)
var snapshotReference = regexp.MustCompile(`^(?:[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}/)?[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}:[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$`)

type snapshotWire struct {
	ID    string   `json:"snapshotID"`
	Names []string `json:"names"`
}

type snapshotUser struct {
	name    string
	expires time.Time
}

func templateName(reference string) string {
	name := reference[strings.LastIndexByte(reference, '/')+1:]
	name, _, _ = strings.Cut(name, ":")
	return name
}

func (p *Provider) CommitTemplate(ctx context.Context, options codesandbox.CommitTemplateOptions) (codesandbox.Template, error) {
	if !p.scopedName(options.TemplateID) || len(options.Label) > 256 || strings.ContainsRune(options.Label, 0) {
		return codesandbox.Template{}, codesandbox.ErrInput
	}
	for _, path := range options.CapturePaths {
		if !validPath(path) {
			return codesandbox.Template{}, codesandbox.ErrInput
		}
	}
	if !segmentPattern.MatchString(options.SandboxID) {
		return codesandbox.Template{}, codesandbox.ErrInput
	}
	release, err := p.beginCapture(ctx, options.SandboxID)
	if err != nil {
		return codesandbox.Template{}, err
	}
	defer release()
	// E2B briefly pauses the guest while capturing its memory. Hold passive
	// inventory observers until the control plane has finished the snapshot.
	p.snapshots.Lock()
	defer p.snapshots.Unlock()
	if err := ctx.Err(); err != nil {
		return codesandbox.Template{}, err
	}
	sandbox, err := p.lookupRecord(ctx, options.SandboxID)
	if err != nil {
		return codesandbox.Template{}, err
	}
	for _, mount := range sandbox.Mounts {
		for _, captured := range options.CapturePaths {
			if captured == mount.Path || strings.HasPrefix(captured, mount.Path+"/") {
				return codesandbox.Template{}, codesandbox.ErrUnsupported
			}
		}
	}
	body := struct {
		Name   string `json:"name"`
		Memory bool   `json:"memory"`
	}{Name: options.TemplateID, Memory: true}
	reply, err := p.send(ctx, http.MethodPost, "/sandboxes/"+sandbox.ID+"/snapshots", nil, body, nil)
	if err != nil {
		return codesandbox.Template{}, err
	}
	var snapshot snapshotWire
	if json.Unmarshal(reply.Body, &snapshot) != nil || !snapshotReference.MatchString(snapshot.ID) || templateName(snapshot.ID) != options.TemplateID {
		return codesandbox.Template{}, codesandbox.ErrUpstream
	}
	return codesandbox.Template{ID: options.TemplateID, Ref: snapshot.ID, CreatedAt: time.Now().UTC(), Label: options.Label, InUse: true}, nil
}

func (p *Provider) GetTemplate(ctx context.Context, id string) (*codesandbox.Template, error) {
	if !p.scopedName(id) {
		return nil, codesandbox.ErrInput
	}
	p.snapshots.RLock()
	defer p.snapshots.RUnlock()
	return p.getTemplate(ctx, id)
}

func (p *Provider) getTemplate(ctx context.Context, id string) (*codesandbox.Template, error) {
	rows, err := p.listTemplates(ctx, id, "")
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return &rows[0], nil
}

func (p *Provider) ListTemplates(ctx context.Context, prefix string) ([]codesandbox.Template, error) {
	p.snapshots.RLock()
	defer p.snapshots.RUnlock()
	return p.listTemplates(ctx, "", prefix)
}

func (p *Provider) listTemplates(ctx context.Context, id, prefix string) ([]codesandbox.Template, error) {
	parameters := url.Values{"limit": {"100"}}
	if id != "" {
		parameters.Set("name", id)
	}
	result := make([]codesandbox.Template, 0)
	seen := make(map[string]string)
	err := visitPages(ctx, p, "/snapshots", parameters, func(row snapshotWire) error {
		name := templateName(row.ID)
		if !p.scopedName(name) || id != "" && name != id || !strings.HasPrefix(name, prefix) {
			return nil
		}
		alias, _, _ := strings.Cut(row.ID, ":")
		hasAlias := slices.ContainsFunc(row.Names, func(reference string) bool {
			name, _, _ := strings.Cut(reference, ":")
			return name == alias
		})
		if !snapshotReference.MatchString(row.ID) || !hasAlias {
			return codesandbox.ErrUpstream
		}
		if previous, exists := seen[name]; exists {
			if previous == row.ID {
				return nil
			}
			return codesandbox.ErrUpstream
		}
		seen[name] = row.ID
		result = append(result, codesandbox.Template{ID: name, Ref: row.ID})
		return nil
	})
	if err != nil || len(result) == 0 {
		return result, err
	}
	inUse := make(map[string]bool)
	now := time.Now()
	for _, user := range p.snapshotUsers {
		if user.expires.After(now) {
			inUse[user.name] = true
		}
	}
	filter := url.Values{scopeLabel: {p.config.Scope}}
	err = p.visitSandboxRows(ctx, url.Values{"metadata": {filter.Encode()}, "limit": {"100"}}, func(row sandboxWire) error {
		if row.State == "running" || row.State == "paused" {
			inUse[templateName(row.Alias)] = true
			inUse[templateName(row.Template)] = true
			inUse[row.Metadata[snapshotLabel]] = true
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	for i := range result {
		result[i].InUse = inUse[result[i].ID]
	}
	return result, nil
}

func (p *Provider) RemoveTemplate(ctx context.Context, id string) error {
	if !p.scopedName(id) {
		return codesandbox.ErrInput
	}
	p.snapshots.Lock()
	defer p.snapshots.Unlock()
	template, err := p.getTemplate(ctx, id)
	if err != nil || template == nil {
		return err
	}
	if template.InUse {
		return codesandbox.ErrTemplateInUse
	}
	_, err = p.send(ctx, http.MethodDelete, "/templates/"+url.PathEscape(template.Ref), nil, nil, nil)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil
	}
	return err
}
