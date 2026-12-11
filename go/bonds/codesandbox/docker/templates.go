package docker

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

var validTemplateID = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._-]{0,110}$`)
var validCapturePath = regexp.MustCompile("^/[^\\x00'\"`$\\\\\\n\\r]*$")

const (
	templateCommitTimeout   = 5 * time.Minute
	templateTransferTimeout = 10 * time.Minute
	templateRegistryTimeout = 5 * time.Minute
)

func validateTemplateID(id string) error {
	if !validTemplateID.MatchString(id) {
		return fmt.Errorf("%w: invalid template id %q", codesandbox.ErrInput, id)
	}
	return nil
}

func validateCapturePath(p string) error {
	if p == "" || !validCapturePath.MatchString(p) || strings.Contains(p, "..") {
		return fmt.Errorf("%w: invalid capture path %q", codesandbox.ErrInput, p)
	}
	return nil
}

func (p *Provider) templateRef(templateID string) string {
	return p.config.TemplateRepository + ":" + templateID
}

func (p *Provider) remoteTemplateRepo() string {
	return p.config.TemplateRegistry + "/" + p.config.TemplateRepository
}

func (p *Provider) remoteTemplateRef(templateID string) string {
	return p.remoteTemplateRepo() + ":" + templateID
}

func parentOfPath(p string) string {
	trimmed := p
	if len(trimmed) > 1 && strings.HasSuffix(trimmed, "/") {
		trimmed = strings.TrimSuffix(trimmed, "/")
	}
	idx := strings.LastIndex(trimmed, "/")
	if idx <= 0 {
		return "/"
	}
	return trimmed[:idx]
}

// assertNoStreamError inspects an NDJSON response body from Docker image push/pull
// streams (which return HTTP 200 even when the registry fails mid-stream).
func assertNoStreamError(body []byte, operation string) error {
	scanner := bufio.NewScanner(bytes.NewReader(body))
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var chunk struct {
			Error       string `json:"error"`
			ErrorDetail *struct {
				Message string `json:"message"`
			} `json:"errorDetail"`
		}
		if json.Unmarshal([]byte(line), &chunk) != nil {
			continue
		}
		if chunk.Error != "" {
			return fmt.Errorf("%w: %s: %s", codesandbox.ErrUpstream, operation, chunk.Error)
		}
		if chunk.ErrorDetail != nil && chunk.ErrorDetail.Message != "" {
			return fmt.Errorf("%w: %s: %s", codesandbox.ErrUpstream, operation, chunk.ErrorDetail.Message)
		}
	}
	return nil
}

func (p *Provider) inUseImageRefs(ctx context.Context) map[string]struct{} {
	var containers []struct {
		Image   string
		ImageID string
	}
	if _, err := p.api(ctx, httpclient.Request{
		URL:   "/containers/json",
		Query: url.Values{"all": {"true"}},
	}, &containers); err != nil {
		// Fail safe: if container listing fails, returning nil marks images in-use
		// so RemoveTemplate cannot delete an image backing a live sandbox.
		return nil
	}
	refs := make(map[string]struct{}, len(containers)*2)
	for _, c := range containers {
		if c.Image != "" {
			refs[c.Image] = struct{}{}
		}
		if c.ImageID != "" {
			refs[strings.TrimPrefix(c.ImageID, "sha256:")] = struct{}{}
		}
	}
	return refs
}

func isImageInUse(inUse map[string]struct{}, ref, imageID string) bool {
	if inUse == nil {
		return true
	}
	if _, ok := inUse[ref]; ok {
		return true
	}
	bare := strings.TrimPrefix(imageID, "sha256:")
	if bare == "" {
		return false
	}
	for used := range inUse {
		if used == bare || strings.HasPrefix(bare, used) || strings.HasPrefix(used, bare) {
			return true
		}
	}
	return false
}

func (p *Provider) execInCaptureContainer(ctx context.Context, containerID, command string) error {
	var created struct{ ID string }
	if _, err := p.api(ctx, httpclient.Request{
		Method: http.MethodPost,
		URL:    "/containers/" + containerID + "/exec",
		Body: map[string]any{
			"Cmd":          []string{"sh", "-c", command},
			"AttachStdout": true,
			"AttachStderr": true,
		},
	}, &created); err != nil {
		return err
	}
	if created.ID == "" {
		return codesandbox.ErrOutput
	}
	if _, err := p.api(ctx, httpclient.Request{
		Method:  http.MethodPost,
		URL:     "/exec/" + created.ID + "/start",
		Timeout: templateTransferTimeout,
		Body:    map[string]bool{"Detach": false, "Tty": false},
	}, nil); err != nil {
		return err
	}
	var inspected struct {
		ExitCode *int
	}
	if _, err := p.api(ctx, httpclient.Request{URL: "/exec/" + created.ID + "/json"}, &inspected); err != nil {
		return err
	}
	if inspected.ExitCode == nil || *inspected.ExitCode != 0 {
		return fmt.Errorf("%w: capture container command exited with %v", codesandbox.ErrUpstream, inspected.ExitCode)
	}
	return nil
}

func (p *Provider) removeContainerBestEffort(ctx context.Context, ref string) {
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	_, _ = p.api(cleanup, httpclient.Request{
		Method: http.MethodDelete,
		URL:    "/containers/" + url.PathEscape(ref),
		Query:  url.Values{"force": {"true"}},
	}, nil)
}

func (p *Provider) openContainerArchive(ctx context.Context, containerID, archivePath string, timeout time.Duration) (io.ReadCloser, error) {
	req := httpclient.Request{
		Method:  http.MethodGet,
		URL:     "/containers/" + containerID + "/archive",
		Query:   url.Values{"path": {archivePath}},
		Timeout: timeout,
	}
	if streamer, ok := p.client.(httpclient.StreamingClient); ok {
		reply, err := streamer.Open(ctx, req)
		if ctx.Err() != nil {
			if reply.Body != nil {
				_ = reply.Body.Close()
			}
			return nil, ctx.Err()
		}
		if err != nil || reply.Status < 200 || reply.Status >= 300 || reply.Body == nil {
			if reply.Body != nil {
				_ = reply.Body.Close()
			}
			if reply.Status == http.StatusNotFound {
				return nil, codesandbox.ErrNotFound
			}
			return nil, codesandbox.ErrUpstream
		}
		return reply.Body, nil
	}
	resp, err := p.api(ctx, req, nil)
	if err != nil {
		return nil, err
	}
	return io.NopCloser(bytes.NewReader(resp.Body)), nil
}

// CommitTemplate captures the requested sandbox paths into a reusable Docker image template.
func (p *Provider) CommitTemplate(ctx context.Context, opts codesandbox.CommitTemplateOptions) (codesandbox.Template, error) {
	if err := validateTemplateID(opts.TemplateID); err != nil {
		return codesandbox.Template{}, err
	}
	if _, err := p.inspect(ctx, opts.SandboxID); err != nil {
		return codesandbox.Template{}, err
	}
	for _, capturePath := range opts.CapturePaths {
		if err := validateCapturePath(capturePath); err != nil {
			return codesandbox.Template{}, err
		}
	}

	captureName := "mol-capture-" + opts.TemplateID
	p.removeContainerBestEffort(ctx, captureName)

	labels := map[string]string{
		labelScope:      p.config.Scope,
		labelTemplateID: opts.TemplateID,
	}
	if opts.Label != "" {
		labels[labelTemplateLabel] = opts.Label
	}

	var created struct{ ID string }
	if _, err := p.api(ctx, httpclient.Request{
		Method: http.MethodPost,
		URL:    "/containers/create",
		Query:  url.Values{"name": {captureName}},
		Body: map[string]any{
			"Image":  p.config.BaseImage,
			"Cmd":    []string{"tail", "-f", "/dev/null"},
			"Labels": labels,
			"HostConfig": map[string]any{
				"NetworkMode":   "none",
				"AutoRemove":    false,
				"RestartPolicy": map[string]string{"Name": ""},
				"CapDrop":       []string{"ALL"},
				"CapAdd":        []string{"CHOWN", "SETGID", "SETUID"},
				"SecurityOpt":   []string{"no-new-privileges"},
				"Memory":        int64(2) << 30,
				"MemorySwap":    int64(2) << 30,
				"PidsLimit":     int64(256),
			},
		},
	}, &created); err != nil {
		return codesandbox.Template{}, err
	}
	if created.ID == "" {
		return codesandbox.Template{}, codesandbox.ErrOutput
	}
	defer p.removeContainerBestEffort(ctx, created.ID)

	if _, err := p.api(ctx, httpclient.Request{
		Method: http.MethodPost,
		URL:    "/containers/" + created.ID + "/start",
	}, nil); err != nil {
		return codesandbox.Template{}, err
	}

	for _, capturePath := range opts.CapturePaths {
		parent := parentOfPath(capturePath)
		if err := p.execInCaptureContainer(ctx, created.ID, fmt.Sprintf("mkdir -p '%s'", parent)); err != nil {
			return codesandbox.Template{}, err
		}
		stream, err := p.openContainerArchive(ctx, opts.SandboxID, capturePath, templateTransferTimeout)
		if err != nil {
			return codesandbox.Template{}, err
		}
		_, uploadErr := p.api(ctx, httpclient.Request{
			Method:  http.MethodPut,
			URL:     "/containers/" + created.ID + "/archive",
			Query:   url.Values{"path": {parent}},
			Header:  http.Header{"Content-Type": {"application/x-tar"}},
			Body:    stream,
			Timeout: templateTransferTimeout,
		}, nil)
		closeErr := stream.Close()
		if uploadErr != nil {
			return codesandbox.Template{}, uploadErr
		}
		if closeErr != nil {
			return codesandbox.Template{}, closeErr
		}
		// Strip setuid/setgid bits from tenant-authored files before committing into a shared template.
		if err := p.execInCaptureContainer(ctx, created.ID, fmt.Sprintf("find '%s' -type f -perm /6000 -exec chmod a-s {} + 2>/dev/null; exit 0", capturePath)); err != nil {
			return codesandbox.Template{}, err
		}
	}

	query := url.Values{
		"container": {created.ID},
		"repo":      {p.config.TemplateRepository},
		"tag":       {opts.TemplateID},
		"pause":     {"false"},
	}
	if opts.Label != "" {
		query.Set("comment", opts.Label)
	}
	if _, err := p.api(ctx, httpclient.Request{
		Method:  http.MethodPost,
		URL:     "/commit",
		Query:   query,
		Timeout: templateCommitTimeout,
	}, nil); err != nil {
		return codesandbox.Template{}, err
	}

	tpl, err := p.GetTemplate(ctx, opts.TemplateID)
	if err != nil {
		return codesandbox.Template{}, err
	}
	if tpl == nil {
		return codesandbox.Template{}, fmt.Errorf("%w: committed template %q could not be read back", codesandbox.ErrOutput, opts.TemplateID)
	}
	return *tpl, nil
}

// GetTemplate returns the template with the given id, or (nil, nil) if absent.
func (p *Provider) GetTemplate(ctx context.Context, templateID string) (*codesandbox.Template, error) {
	if err := validateTemplateID(templateID); err != nil {
		return nil, err
	}
	ref := p.templateRef(templateID)
	var image struct {
		ID      string `json:"Id"`
		Created string `json:"Created"`
		Size    *int64 `json:"Size"`
		Config  *struct {
			Labels map[string]string `json:"Labels"`
		} `json:"Config"`
	}
	_, err := p.api(ctx, httpclient.Request{
		URL: "/images/" + url.PathEscape(ref) + "/json",
	}, &image)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}

	inUse := p.inUseImageRefs(ctx)
	var labels map[string]string
	if image.Config != nil {
		labels = image.Config.Labels
	}
	id := templateID
	if v := labels[labelTemplateID]; v != "" {
		id = v
	}
	var createdAt time.Time
	if image.Created != "" {
		createdAt, _ = time.Parse(time.RFC3339Nano, image.Created)
	}
	return &codesandbox.Template{
		ID:        id,
		Ref:       ref,
		CreatedAt: createdAt,
		SizeBytes: image.Size,
		Label:     labels[labelTemplateLabel],
		InUse:     isImageInUse(inUse, ref, image.ID),
	}, nil
}

// ListTemplates enumerates committed templates matching the optional id prefix.
func (p *Provider) ListTemplates(ctx context.Context, prefix string) ([]codesandbox.Template, error) {
	filters, _ := json.Marshal(map[string][]string{"reference": {p.config.TemplateRepository + ":*"}})
	var images []struct {
		ID       string            `json:"Id"`
		RepoTags []string          `json:"RepoTags"`
		Created  *int64            `json:"Created"`
		Size     *int64            `json:"Size"`
		Labels   map[string]string `json:"Labels"`
	}
	if _, err := p.api(ctx, httpclient.Request{
		URL:   "/images/json",
		Query: url.Values{"filters": {string(filters)}},
	}, &images); err != nil {
		return nil, err
	}

	inUse := p.inUseImageRefs(ctx)
	repoPrefix := p.config.TemplateRepository + ":"
	result := make([]codesandbox.Template, 0, len(images))
	for _, img := range images {
		for _, tag := range img.RepoTags {
			if !strings.HasPrefix(tag, repoPrefix) {
				continue
			}
			id := strings.TrimPrefix(tag, repoPrefix)
			if v := img.Labels[labelTemplateID]; v != "" {
				id = v
			}
			if prefix != "" && !strings.HasPrefix(id, prefix) {
				continue
			}
			var createdAt time.Time
			if img.Created != nil && *img.Created > 0 {
				createdAt = time.Unix(*img.Created, 0).UTC()
			}
			sizeCopy := img.Size
			result = append(result, codesandbox.Template{
				ID:        id,
				Ref:       tag,
				CreatedAt: createdAt,
				SizeBytes: sizeCopy,
				Label:     img.Labels[labelTemplateLabel],
				InUse:     isImageInUse(inUse, tag, img.ID),
			})
		}
	}
	slices.SortFunc(result, func(a, b codesandbox.Template) int {
		return strings.Compare(a.ID, b.ID)
	})
	return result, nil
}

// RemoveTemplate deletes a committed template, refusing while any container references it.
func (p *Provider) RemoveTemplate(ctx context.Context, templateID string) error {
	tpl, err := p.GetTemplate(ctx, templateID)
	if err != nil {
		return err
	}
	if tpl == nil {
		return nil
	}
	if tpl.InUse {
		return fmt.Errorf("%w: template %q (%s) is still referenced by a container", codesandbox.ErrTemplateInUse, templateID, tpl.Ref)
	}
	_, err = p.api(ctx, httpclient.Request{
		Method: http.MethodDelete,
		URL:    "/images/" + url.PathEscape(tpl.Ref),
	}, nil)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil
	}
	return err
}

func (p *Provider) requireTemplateRegistry() error {
	if p.config.TemplateRegistry == "" {
		return fmt.Errorf("%w: no template registry configured (set TemplateRegistry or SANDBOX_TEMPLATE_REGISTRY)", codesandbox.ErrUnsupported)
	}
	return nil
}

// PublishTemplate tags and pushes a local template to the configured remote registry.
func (p *Provider) PublishTemplate(ctx context.Context, templateID string) error {
	if err := p.requireTemplateRegistry(); err != nil {
		return err
	}
	tpl, err := p.GetTemplate(ctx, templateID)
	if err != nil {
		return err
	}
	if tpl == nil {
		return fmt.Errorf("%w: local template %q does not exist", codesandbox.ErrNotFound, templateID)
	}
	remoteRepo := p.remoteTemplateRepo()
	if _, err := p.api(ctx, httpclient.Request{
		Method: http.MethodPost,
		URL:    "/images/" + url.PathEscape(tpl.Ref) + "/tag",
		Query:  url.Values{"repo": {remoteRepo}, "tag": {templateID}},
	}, nil); err != nil {
		return err
	}
	resp, err := p.api(ctx, httpclient.Request{
		Method:  http.MethodPost,
		URL:     "/images/" + url.PathEscape(remoteRepo) + "/push",
		Query:   url.Values{"tag": {templateID}},
		Header:  http.Header{"X-Registry-Auth": {p.config.TemplateRegistryAuth}},
		Timeout: templateRegistryTimeout,
	}, nil)
	if err != nil {
		return err
	}
	return assertNoStreamError(resp.Body, "push of "+p.remoteTemplateRef(templateID))
}

// FetchTemplate pulls a template from the configured registry and tags it locally.
// Returns (nil, nil) when the registry does not contain the template.
func (p *Provider) FetchTemplate(ctx context.Context, templateID string) (*codesandbox.Template, error) {
	if err := p.requireTemplateRegistry(); err != nil {
		return nil, err
	}
	if err := validateTemplateID(templateID); err != nil {
		return nil, err
	}
	remoteRepo := p.remoteTemplateRepo()
	remoteRef := p.remoteTemplateRef(templateID)
	resp, err := p.api(ctx, httpclient.Request{
		Method:  http.MethodPost,
		URL:     "/images/create",
		Query:   url.Values{"fromImage": {remoteRepo}, "tag": {templateID}},
		Header:  http.Header{"X-Registry-Auth": {p.config.TemplateRegistryAuth}},
		Timeout: templateRegistryTimeout,
	}, nil)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		if isRegistryNotFound(resp.Body) {
			return nil, nil
		}
		return nil, err
	}
	if streamErr := assertNoStreamError(resp.Body, "pull of "+remoteRef); streamErr != nil {
		if isRegistryNotFound([]byte(streamErr.Error())) {
			return nil, nil
		}
		return nil, streamErr
	}
	if _, err := p.api(ctx, httpclient.Request{
		Method: http.MethodPost,
		URL:    "/images/" + url.PathEscape(remoteRef) + "/tag",
		Query:  url.Values{"repo": {p.config.TemplateRepository}, "tag": {templateID}},
	}, nil); err != nil {
		return nil, err
	}
	return p.GetTemplate(ctx, templateID)
}

func isRegistryNotFound(body []byte) bool {
	lower := strings.ToLower(string(body))
	return strings.Contains(lower, "manifest unknown") ||
		strings.Contains(lower, "not found") ||
		strings.Contains(lower, "404")
}
