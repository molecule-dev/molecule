package aitools

import (
	"archive/zip"
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strings"
)

const (
	maxTraceNetworkBytes = 8 << 20
	maxTraceNetworkLine  = 512 << 10
	maxTraceRequests     = 6
	maxTraceZipMembers   = 4096
)

var traceContextName = regexp.MustCompile(`^([0-9]{1,8})-trace\.network$`)
var traceNetworkError = regexp.MustCompile(`^(?:net::ERR_|NS_ERROR_)[A-Z0-9_]{1,96}$`)

// PlaywrightTraceRequest describes a same-origin browser request using its recorded response and credential presence.
type PlaywrightTraceRequest struct {
	Method            string   `json:"method"`
	Path              string   `json:"path"`
	Status            int      `json:"status"`
	Failure           string   `json:"failure,omitempty"`
	Type              string   `json:"type,omitempty"`
	Context           string   `json:"context"`
	StartedAt         *float64 `json:"startedAt,omitempty"`
	SentAuthorization bool     `json:"sentAuthorization"`
	Authorization     string   `json:"authorization,omitempty"`
	SentCookie        bool     `json:"sentCookie"`
}

// PlaywrightTraceRequests is the bounded request evidence read from a Playwright archive.
type PlaywrightTraceRequests struct {
	Requests        []PlaywrightTraceRequest `json:"requests"`
	OmittedRequests int                      `json:"omittedRequests"`
	Partial         bool                     `json:"partial"`
}

type traceSnapshot struct {
	Type     string `json:"type"`
	Snapshot struct {
		Request struct {
			URL     string                         `json:"url"`
			Method  string                         `json:"method"`
			Headers []struct{ Name, Value string } `json:"headers"`
		} `json:"request"`
		Response struct {
			Status  int    `json:"status"`
			Failure string `json:"_failureText"`
		} `json:"response"`
		ResourceType string   `json:"_resourceType"`
		StartedAt    *float64 `json:"_monotonicTime"`
	} `json:"snapshot"`
}

// ReadPlaywrightTraceRequests reads same-origin network evidence from a local zip.
// It records credential presence, limits output, and leaves request bodies inside the archive.
func (p *Project) ReadPlaywrightTraceRequests(ctx context.Context, path, origin string) (PlaywrightTraceRequests, error) {
	result := PlaywrightTraceRequests{Requests: []PlaywrightTraceRequest{}}
	if p == nil || p.root == nil {
		return result, ErrScope
	}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	base, err := url.Parse(origin)
	if err != nil || base.Hostname() == "" || base.User != nil ||
		(base.Scheme != "http" && base.Scheme != "https") || (base.Path != "" && base.Path != "/") ||
		base.ForceQuery || base.RawQuery != "" || base.Fragment != "" {
		return result, ErrInput
	}
	name, err := p.local(path)
	if err != nil || name == "." {
		return result, ErrScope
	}
	expected, err := p.scopedInfo(name)
	if err != nil || !expected.Mode().IsRegular() || expected.Size() > MaxRetainedAttachmentBytes {
		return result, ErrFile
	}
	file, err := p.root.Open(name)
	if err != nil {
		return result, ErrFile
	}
	defer file.Close()
	actual, err := file.Stat()
	if err != nil || !os.SameFile(expected, actual) || actual.Size() != expected.Size() {
		return result, ErrFile
	}
	archive, err := zip.NewReader(file, actual.Size())
	if err != nil || len(archive.File) > maxTraceZipMembers {
		return result, ErrFile
	}
	remaining := uint64(maxTraceNetworkBytes)
	var parsed bool
	for _, entry := range archive.File {
		contextID := "0"
		if entry.Name != "trace.network" {
			match := traceContextName.FindStringSubmatch(entry.Name)
			if match == nil {
				continue
			}
			contextID = match[1]
		}
		if err := ctx.Err(); err != nil {
			return result, err
		}
		if entry.UncompressedSize64 > remaining {
			result.Partial = true
			continue
		}
		remaining -= entry.UncompressedSize64
		parsed = true
		if !p.readTraceNetwork(ctx, entry, base, contextID, &result) {
			result.Partial = true
		}
	}
	result.Partial = result.Partial || !parsed
	return result, ctx.Err()
}

func (p *Project) readTraceNetwork(ctx context.Context, entry *zip.File, base *url.URL, id string, result *PlaywrightTraceRequests) bool {
	reader, err := entry.Open()
	if err != nil {
		return false
	}
	defer reader.Close()
	limit := &io.LimitedReader{R: reader, N: int64(entry.UncompressedSize64) + 1}
	scanner := bufio.NewScanner(limit)
	scanner.Buffer(make([]byte, 16<<10), maxTraceNetworkLine)
	complete := true
	for scanner.Scan() {
		if ctx.Err() != nil {
			return false
		}
		var event traceSnapshot
		if json.Unmarshal(scanner.Bytes(), &event) != nil {
			complete = false
			continue
		}
		if request, ok := p.traceRequest(base, id, event); ok {
			result.Requests = append(result.Requests, request)
			sort.SliceStable(result.Requests, func(i, j int) bool {
				return traceRequestFailed(result.Requests[i]) && !traceRequestFailed(result.Requests[j])
			})
			if len(result.Requests) > maxTraceRequests {
				result.Requests = result.Requests[:maxTraceRequests]
				result.OmittedRequests++
			}
		}
	}
	return complete && scanner.Err() == nil && limit.N > 0
}

func (p *Project) traceRequest(base *url.URL, id string, event traceSnapshot) (PlaywrightTraceRequest, bool) {
	snapshot := event.Snapshot
	if event.Type != "resource-snapshot" || snapshot.Response.Status < -1 || snapshot.Response.Status > 599 {
		return PlaywrightTraceRequest{}, false
	}
	target, err := url.Parse(snapshot.Request.URL)
	if err != nil || target.User != nil || !strings.EqualFold(base.Host, target.Host) || base.Scheme != target.Scheme {
		return PlaywrightTraceRequest{}, false
	}
	method := strings.ToUpper(snapshot.Request.Method)
	switch method {
	case "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS":
	default:
		return PlaywrightTraceRequest{}, false
	}
	path := p.mask(tracePath(target.Path))
	if path == "" {
		path = "/"
	}
	request := PlaywrightTraceRequest{Method: method, Path: boundPlaywrightLabel(path), Status: snapshot.Response.Status,
		Context: id, StartedAt: snapshot.StartedAt}
	switch snapshot.ResourceType {
	case "document", "fetch", "xhr", "script", "stylesheet", "image", "font", "media", "eventsource", "websocket", "manifest", "texttrack", "other":
		request.Type = snapshot.ResourceType
	}
	if traceNetworkError.MatchString(snapshot.Response.Failure) {
		request.Failure = snapshot.Response.Failure
	}
	for _, header := range snapshot.Request.Headers {
		switch {
		case strings.EqualFold(header.Name, "authorization"):
			request.SentAuthorization = true
			if words := strings.Fields(header.Value); len(words) > 1 {
				switch strings.ToLower(words[0]) {
				case "basic", "bearer", "digest", "negotiate", "token":
					request.Authorization = words[0]
				}
			}
		case strings.EqualFold(header.Name, "cookie"):
			request.SentCookie = true
		}
	}
	return request, true
}

func tracePath(path string) string {
	parts := strings.Split(path, "/")
	for i, part := range parts {
		switch strings.ToLower(part) {
		case "reset-password", "token", "oauth-state", "authorization", "api-key":
			if i+1 < len(parts) && parts[i+1] != "" {
				return strings.Join(parts[:i+1], "/") + "/[REDACTED]"
			}
		}
	}
	return path
}

func traceRequestFailed(request PlaywrightTraceRequest) bool {
	return request.Status >= 400 || (request.Status <= 0 && request.Failure != "" && request.Failure != "net::ERR_ABORTED")
}
