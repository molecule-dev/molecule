package aitools

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	// MaxTraceArtifacts is how many traces one read reports, newest first.
	MaxTraceArtifacts = 12
	// MaxTracedRequests is how many requests one test's trace contributes.
	MaxTracedRequests = 6
	// MaxTracedConsole is how many console lines one test's trace contributes.
	MaxTracedConsole = 4
	// MaxTracedActions is how many of the page's own actions one test's trace contributes.
	MaxTracedActions = 40
	// MaxTracedBodyChars is how much of a 4xx request's sent or response body is kept.
	MaxTracedBodyChars = 300
	// MaxTraceNoteTests is how many tests the note in a run's result names.
	MaxTraceNoteTests = 5
	// MaxTraceNoteRequests is how many requests the note names per test.
	MaxTraceNoteRequests = 4
	// TraceNoteLoopRepeats is how many times one test may send the same method+path before calling it a render loop.
	TraceNoteLoopRepeats = 20
	// TraceNoteURLChars is how long a URL the note prints before truncating.
	TraceNoteURLChars = 96
	// TraceNoteSentChars is how much of a sent body the note prints.
	TraceNoteSentChars = 160
	// TraceNoteGotChars is how much of a response body the note prints.
	TraceNoteGotChars = 120
	// TraceNoteLeadGotChars is how much of the failing step's response body the note prints.
	TraceNoteLeadGotChars = 200
	// DiagnosisTraceFlag is the `--trace` flag added when a diagnosis run would record none.
	DiagnosisTraceFlag = "--trace=retain-on-failure"

	maxTracedWebSocketChars = 600
	maxCountMatches         = 6
	maxCountTextChars       = 90
	maxCountPathDepth       = 4
	traceNoteFailureChars   = 120
	recurrenceLineWindow    = 40
	defaultAPIPrefix        = "/api"
	traceConfigReadBudget   = 6
	traceImportReadBudget   = 6
)

// TraceRequest is one request a traced page made, as `*.network` records it.
type TraceRequest struct {
	Method            string   `json:"method"`
	Path              string   `json:"path"`
	Status            int      `json:"status"`
	Failure           string   `json:"failure,omitempty"`
	Sent              string   `json:"sent,omitempty"`
	Got               string   `json:"got,omitempty"`
	Type              string   `json:"type,omitempty"`
	StartedAt         *float64 `json:"startedAt,omitempty"`
	SentAuthorization bool     `json:"sentAuthorization,omitempty"`
	Authorization     string   `json:"authorization,omitempty"`
	SentCookie        bool     `json:"sentCookie,omitempty"`
	Context           string   `json:"context,omitempty"`
	PageID            string   `json:"pageId,omitempty"`
}

// TraceLastAction is the test's last user action before the failing assertion and the requests it caused.
type TraceLastAction struct {
	API        string         `json:"api"`
	Start      float64        `json:"start"`
	End        *float64       `json:"end"`
	Requests   []TraceRequest `json:"requests"`
	PageBefore string         `json:"pageBefore,omitempty"`
	PageAfter  string         `json:"pageAfter,omitempty"`
}

// TraceAction is one timed action the traced page performed.
type TraceAction struct {
	API      string   `json:"api"`
	Start    float64  `json:"start"`
	End      *float64 `json:"end"`
	Context  string   `json:"context,omitempty"`
	PageID   string   `json:"pageId,omitempty"`
	FrameID  string   `json:"frameId,omitempty"`
	Selector string   `json:"selector,omitempty"`
	Value    string   `json:"value,omitempty"`
}

// TraceContextEvidence holds app requests recorded by another browser context opened by the test.
type TraceContextEvidence struct {
	Context  string         `json:"context"`
	Requests []TraceRequest `json:"requests"`
}

// TraceMissingText records text a failing assertion waited for that a same-page API response carried.
type TraceMissingText struct {
	Text    string `json:"text"`
	Method  string `json:"method"`
	Path    string `json:"path"`
	Dropped bool   `json:"dropped,omitempty"`
}

// TraceReadContradiction records a write response boolean contradicted by a later GET of the same resource.
type TraceReadContradiction struct {
	Field      string       `json:"field"`
	WriteValue bool         `json:"writeValue"`
	ReadValue  bool         `json:"readValue"`
	Write      TraceRequest `json:"write"`
	Read       TraceRequest `json:"read"`
}

// TraceHiddenBoxImage describes a lone `<img>` child inside an element Playwright reported as hidden.
type TraceHiddenBoxImage struct {
	Src       string `json:"src,omitempty"`
	Width     string `json:"width,omitempty"`
	Height    string `json:"height,omitempty"`
	Style     string `json:"style,omitempty"`
	ClassName string `json:"className,omitempty"`
	Alt       string `json:"alt,omitempty"`
}

// TraceHiddenBox records a resolved visibility failure whose box is empty or hidden.
type TraceHiddenBox struct {
	Locator string               `json:"locator"`
	Tag     string               `json:"tag"`
	Style   string               `json:"style,omitempty"`
	Image   *TraceHiddenBoxImage `json:"image,omitempty"`
	Empty   bool                 `json:"empty,omitempty"`
}

// TraceCountMatch describes one element matched by a failing locator count assertion.
type TraceCountMatch struct {
	Tag     string `json:"tag"`
	Classes string `json:"classes,omitempty"`
	Text    string `json:"text,omitempty"`
	Path    string `json:"path,omitempty"`
	InForm  bool   `json:"inForm,omitempty"`
}

// TraceCountMismatch describes a failing locator count assertion and its matched snapshot elements.
type TraceCountMismatch struct {
	Locator      string            `json:"locator"`
	Selector     string            `json:"selector,omitempty"`
	Expected     int               `json:"expected"`
	Received     int               `json:"received"`
	Source       string            `json:"source"`
	Matched      []TraceCountMatch `json:"matched,omitempty"`
	MatchedTotal *int              `json:"matchedTotal,omitempty"`
	MatchedFrom  string            `json:"matchedFrom,omitempty"`
	Unreadable   string            `json:"unreadable,omitempty"`
}

// TraceRequestRepeat records one method+path sent repeatedly by a test's page.
type TraceRequestRepeat struct {
	Method string   `json:"method"`
	Path   string   `json:"path"`
	Count  int      `json:"count"`
	Status int      `json:"status,omitempty"`
	Type   string   `json:"type,omitempty"`
	MS     *float64 `json:"ms,omitempty"`
}

// TraceTimeoutTimingSlowest is one slowest successful response recorded inside a whole-test timeout.
type TraceTimeoutTimingSlowest struct {
	Method  string  `json:"method"`
	Path    string  `json:"path"`
	Status  int     `json:"status"`
	WaitMS  float64 `json:"waitMs"`
	TotalMS float64 `json:"totalMs"`
}

// TraceTimeoutTiming holds browser response wait attribution for a whole-test timeout.
type TraceTimeoutTiming struct {
	BudgetMS       float64                     `json:"budgetMs"`
	ResponseWaitMS float64                     `json:"responseWaitMs"`
	Slowest        []TraceTimeoutTimingSlowest `json:"slowest"`
}

// TraceArtifact holds the parsed evidence from one Playwright `trace.zip`.
type TraceArtifact struct {
	Spec              string                  `json:"spec"`
	Line              int                     `json:"line"`
	Requests          []TraceRequest          `json:"requests"`
	TimeoutTiming     *TraceTimeoutTiming     `json:"timeoutTiming,omitempty"`
	Lead              *TraceRequest           `json:"lead,omitempty"`
	Console           []string                `json:"console"`
	LastAction        *TraceLastAction        `json:"lastAction,omitempty"`
	Actions           []TraceAction           `json:"actions"`
	Unattributed      bool                    `json:"unattributed,omitempty"`
	OtherContexts     []TraceContextEvidence  `json:"otherContexts,omitempty"`
	MissingText       *TraceMissingText       `json:"missingText,omitempty"`
	ReadContradiction *TraceReadContradiction `json:"readContradiction,omitempty"`
	HiddenBox         *TraceHiddenBox         `json:"hiddenBox,omitempty"`
	CountMismatch     *TraceCountMismatch     `json:"countMismatch,omitempty"`
	Repeated          []TraceRequestRepeat    `json:"repeated,omitempty"`
	Dir               string                  `json:"dir,omitempty"`
}

// TraceRunFailure is the runner's own report for one failing test.
type TraceRunFailure struct {
	Spec      string   `json:"spec"`
	Line      int      `json:"line"`
	Operation string   `json:"operation,omitempty"`
	BudgetMS  *float64 `json:"budgetMs,omitempty"`
}

// TraceCallSite maps an app request method+path to the source file sending it.
type TraceCallSite struct {
	Method string `json:"method"`
	Path   string `json:"path"`
	File   string `json:"file"`
}

// TraceRunReport is the runner's own report supplied alongside parsed traces.
type TraceRunReport struct {
	Failures               []TraceRunFailure `json:"failures,omitempty"`
	ProductionBuildAdvised bool              `json:"productionBuildAdvised,omitempty"`
	AuthEndpoints          []string          `json:"authEndpoints,omitempty"`
	CallSites              []TraceCallSite   `json:"callSites,omitempty"`
}

// DiagnosisTraceRewrite is the result of DiagnosisTraceCommand.
type DiagnosisTraceRewrite struct {
	Command string `json:"command"`
	Change  string `json:"change,omitempty"`
}

// DiagnosisTraceArgs configures DiagnosisTraceCommand.
type DiagnosisTraceArgs struct {
	Command            string
	Cwd                string
	ReadFile           func(ctx context.Context, path string) (string, error)
	ReadDir            func(ctx context.Context, path string) ([]BackendDirEntry, error)
	ApprovedExclusions []string
}

var (
	reWhitespaceCollapse = regexp.MustCompile(`\s+`)
	reWrappedDataPrefix  = regexp.MustCompile(`^\{\s*"data"\s*:`)
	reStaticAssetPath    = regexp.MustCompile(`(?i)^/(?:sw|service-worker)\.js(?:[?#]|$)|/manifest\.webmanifest(?:[?#]|$)|/favicon[^/]*(?:[?#]|$)|/fonts?/`)
	reShellFilePath      = regexp.MustCompile(`(?i)^/workbox-[^/]*\.js(?:[?#]|$)|^/icons/|^/(?:apple-touch-icon|og-image|splash)[^/]*(?:[?#]|$)`)
	reStaticAssetDir     = regexp.MustCompile(`(?i)^/(?:assets|@vite|__mol)/`)
	reRequestCancelled   = regexp.MustCompile(`(?i)\b(?:net::ERR_ABORTED|NS_BINDING_ABORTED|AbortError)\b|^(?:aborted|cancelled|canceled)$`)
	reSplitLocation      = regexp.MustCompile(`^(.*):(\d+)$`)
	reNetworkError       = regexp.MustCompile(`\bnet::ERR_[A-Z0-9_]+\b`)
	reOneSegmentPrefix   = regexp.MustCompile(`^/[^/]+$`)
	reAbsoluteURL        = regexp.MustCompile(`(?i)^[a-z][a-z0-9+.-]*://`)
	reHostPortTarget     = regexp.MustCompile(`(?i)^[a-z0-9.-]+(?::\d+)?$`)
	reCredExchangePath   = regexp.MustCompile(`(?i)(?:^|/)(?:login|log-in|signin|sign-in|register|signup|sign-up|token)(?:/|$)`)
	reCredField          = regexp.MustCompile(`(?i)"(?:password|credentials|grant_type|refresh_token)"\s*:`)
	reCredIdentity       = regexp.MustCompile(`(?i)"(?:email|username)"\s*:`)
	reCredGrantField     = regexp.MustCompile(`(?i)"(?:credentials|grant_type|refresh_token)"\s*:`)
	reNavigationAction   = regexp.MustCompile(`\.(?:goto|reload|goBack|goForward)$`)
	reGotoAction         = regexp.MustCompile(`\.goto$`)
	reLogoutPath         = regexp.MustCompile(`(?i)/(?:users/)?logout$`)
	reFieldNameDouble    = regexp.MustCompile(`\[\s*name\s*=\s*"([^"]*)"\s*\]`)
	reFieldNameSingle    = regexp.MustCompile(`\[\s*name\s*=\s*'([^']*)'\s*\]`)
	reFieldNameBare      = regexp.MustCompile(`\[\s*name\s*=\s*([^\s\]]+)\s*\]`)
	reWriteHTTPMethod    = regexp.MustCompile(`^(?:POST|PUT|PATCH)$`)
	reFontDecodeFailure  = regexp.MustCompile(`(?i)Failed to decode downloaded font:\s*(\S+)\s*\|\s*OTS parsing error:\s*(.+?)\s*$`)
	reInvalidSfntVersion = regexp.MustCompile(`(?i)invalid sfntVersion:\s*(\d+)`)
	reImageSizeRule      = regexp.MustCompile(`(?:^|;)\s*(?:width|height|max-width|max-height)\s*:`)
	reHidingRule         = regexp.MustCompile(`(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)`)
	reTraceSettingRaw    = regexp.MustCompile(`trace:\s*(?:\{[^{}]*?mode:\s*)?['"]?(on-first-retry|on-all-retries|retain-on-failure|on|off)`)
	reTraceKey           = regexp.MustCompile(`trace:`)
	rePWValueFlag        = regexp.MustCompile(`^(?:--config|-c|--grep|-g|--grep-invert|-G|--reporter|--project|--output|--timeout|--repeat-each|--browser|--trace|--retries|--workers|--global-timeout|--max-failures|--update-source-method)$`)
	rePWTestSegment      = regexp.MustCompile(`^playwright\s+test\b`)
	reImportExportFrom   = regexp.MustCompile(`\b(import|export)\s+([^;'"` + "`" + `]*?)\bfrom\s*(['"])([^'"\n]+)(['"])`)
	reRequireImportCall  = regexp.MustCompile(`\b(?:require|import)\s*\(\s*(['"])(\.\.?/[^'"\n]+)(['"])\s*\)`)
	reBareRelativeImport = regexp.MustCompile(`\bimport\s*(['"])(\.\.?/[^'"\n]+)(['"])`)
	reVarRequireImport   = regexp.MustCompile(`\b(?:const|let|var)\s+([\w$]+)\s*=\s*\(?\s*(?:await\s+)?(?:require|import)\s*\(\s*(['"])([^'"\n]+)(['"])`)
	reIdentTokens        = regexp.MustCompile(`[\w$]+`)
	reModuleExt          = regexp.MustCompile(`\.[cm]?[jt]sx?$`)
)

var staticAssetTypes = map[string]bool{
	"font":       true,
	"image":      true,
	"stylesheet": true,
	"script":     true,
	"manifest":   true,
}

var navigationOperations = map[string]bool{
	"goto":             true,
	"waitForURL":       true,
	"waitForLoadState": true,
	"reload":           true,
}

var recordingTraceModes = map[string]bool{
	"on":                true,
	"retain-on-failure": true,
}

var retryTraceModes = map[string]bool{
	"on-first-retry": true,
	"on-all-retries": true,
}

var playwrightConfigNames = []string{
	"playwright.config.ts",
	"playwright.config.js",
	"playwright.config.mts",
	"playwright.config.mjs",
	"playwright.config.cts",
	"playwright.config.cjs",
}

func jsonFloat(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) {
			return 0, false
		}
		return n, true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return f, true
	case string:
		if strings.TrimSpace(n) == "" {
			return 0, false
		}
		f, err := strconv.ParseFloat(strings.TrimSpace(n), 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return f, true
	default:
		return 0, false
	}
}

func jsonStrictFloat(v any) (float64, bool) {
	f, ok := v.(float64)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	return f, true
}

func jsonString(v any) string {
	if v == nil {
		return ""
	}
	switch s := v.(type) {
	case string:
		return s
	default:
		return fmt.Sprint(v)
	}
}

func parseTraceRequest(value any) *TraceRequest {
	r, ok := value.(map[string]any)
	if !ok || r == nil {
		return nil
	}
	status := 0
	if n, ok := jsonFloat(r["status"]); ok {
		status = int(n)
	}
	req := &TraceRequest{
		Method: jsonString(r["method"]),
		Path:   jsonString(r["path"]),
		Status: status,
	}
	if s, ok := r["failure"].(string); ok && s != "" {
		req.Failure = s
	}
	if s, ok := r["sent"].(string); ok && s != "" {
		req.Sent = s
	}
	if s, ok := r["got"].(string); ok && s != "" {
		req.Got = s
	}
	if s, ok := r["type"].(string); ok && s != "" {
		req.Type = s
	}
	if r["startedAt"] != nil {
		if n, ok := jsonFloat(r["startedAt"]); ok {
			req.StartedAt = &n
		}
	}
	if b, ok := r["sentAuthorization"].(bool); ok && b {
		req.SentAuthorization = true
	}
	if s, ok := r["authorization"].(string); ok && s != "" {
		req.Authorization = s
	}
	if b, ok := r["sentCookie"].(bool); ok && b {
		req.SentCookie = true
	}
	if s, ok := r["context"].(string); ok && s != "" {
		req.Context = s
	}
	if s, ok := r["pageId"].(string); ok && s != "" {
		req.PageID = s
	}
	return req
}

func parseTimeoutTiming(value any) *TraceTimeoutTiming {
	r, ok := value.(map[string]any)
	if !ok || r == nil {
		return nil
	}
	budgetMs, ok1 := jsonStrictFloat(r["budgetMs"])
	responseWaitMs, ok2 := jsonStrictFloat(r["responseWaitMs"])
	if !ok1 || budgetMs <= 0 || !ok2 || responseWaitMs < budgetMs*0.5 || responseWaitMs > budgetMs {
		return nil
	}
	rawSlowest, ok := r["slowest"].([]any)
	if !ok || len(rawSlowest) == 0 || len(rawSlowest) > 3 {
		return nil
	}
	slowest := make([]TraceTimeoutTimingSlowest, 0, len(rawSlowest))
	anyOneSecond := false
	for _, entry := range rawSlowest {
		m, ok := entry.(map[string]any)
		if !ok || m == nil {
			return nil
		}
		method, okM := m["method"].(string)
		path, okP := m["path"].(string)
		statusF, okS := jsonStrictFloat(m["status"])
		waitMs, okW := jsonStrictFloat(m["waitMs"])
		totalMs, okT := jsonStrictFloat(m["totalMs"])
		if !okM || !okP || !okS || statusF < 200 || statusF >= 400 ||
			!okW || waitMs < 0 || !okT || totalMs < waitMs || totalMs > budgetMs+1 {
			return nil
		}
		if waitMs >= 1000 {
			anyOneSecond = true
		}
		slowest = append(slowest, TraceTimeoutTimingSlowest{
			Method:  method,
			Path:    path,
			Status:  int(statusF),
			WaitMS:  waitMs,
			TotalMS: totalMs,
		})
	}
	if !anyOneSecond {
		return nil
	}
	return &TraceTimeoutTiming{
		BudgetMS:       budgetMs,
		ResponseWaitMS: responseWaitMs,
		Slowest:        slowest,
	}
}

func parseMissingText(value any) *TraceMissingText {
	raw, ok := value.(map[string]any)
	if !ok || raw == nil {
		return nil
	}
	text, okT := raw["text"].(string)
	method, okM := raw["method"].(string)
	path, okP := raw["path"].(string)
	if !okT || text == "" || !okM || method == "" || !okP || path == "" {
		return nil
	}
	dropped, _ := raw["dropped"].(bool)
	return &TraceMissingText{
		Text:    text,
		Method:  method,
		Path:    path,
		Dropped: dropped,
	}
}

func parseReadContradiction(value any) *TraceReadContradiction {
	raw, ok := value.(map[string]any)
	if !ok || raw == nil {
		return nil
	}
	field, okF := raw["field"].(string)
	writeVal, okW := raw["writeValue"].(bool)
	readVal, okR := raw["readValue"].(bool)
	if !okF || field == "" || !okW || !okR {
		return nil
	}
	writeReq := parseTraceRequest(raw["write"])
	readReq := parseTraceRequest(raw["read"])
	if writeReq == nil || readReq == nil {
		return nil
	}
	return &TraceReadContradiction{
		Field:      field,
		WriteValue: writeVal,
		ReadValue:  readVal,
		Write:      *writeReq,
		Read:       *readReq,
	}
}

func parseHiddenBox(value any) *TraceHiddenBox {
	raw, ok := value.(map[string]any)
	if !ok || raw == nil {
		return nil
	}
	locator, okL := raw["locator"].(string)
	tag, okT := raw["tag"].(string)
	if !okL || locator == "" || !okT || tag == "" {
		return nil
	}
	out := &TraceHiddenBox{
		Locator: locator,
		Tag:     tag,
	}
	if s, ok := raw["style"].(string); ok && s != "" {
		out.Style = s
	}
	if imgRaw, ok := raw["image"].(map[string]any); ok && imgRaw != nil {
		img := &TraceHiddenBoxImage{}
		if s, ok := imgRaw["src"].(string); ok && s != "" {
			img.Src = s
		}
		if s, ok := imgRaw["width"].(string); ok && s != "" {
			img.Width = s
		}
		if s, ok := imgRaw["height"].(string); ok && s != "" {
			img.Height = s
		}
		if s, ok := imgRaw["style"].(string); ok && s != "" {
			img.Style = s
		}
		if s, ok := imgRaw["className"].(string); ok && s != "" {
			img.ClassName = s
		}
		if s, ok := imgRaw["alt"].(string); ok && s != "" {
			img.Alt = s
		}
		out.Image = img
	}
	if b, ok := raw["empty"].(bool); ok && b {
		out.Empty = true
	}
	return out
}

func parseCountMismatch(value any) *TraceCountMismatch {
	raw, ok := value.(map[string]any)
	if !ok || raw == nil {
		return nil
	}
	locator, okL := raw["locator"].(string)
	expectedF, okE := jsonStrictFloat(raw["expected"])
	receivedF, okR := jsonStrictFloat(raw["received"])
	source, okS := raw["source"].(string)
	if !okL || locator == "" || !okE || !okR || !okS || (source != "assertion" && source != "locator-count") {
		return nil
	}
	out := &TraceCountMismatch{
		Locator:  locator,
		Expected: int(expectedF),
		Received: int(receivedF),
		Source:   source,
	}
	if s, ok := raw["selector"].(string); ok && s != "" {
		out.Selector = s
	}
	if arr, ok := raw["matched"].([]any); ok {
		matched := make([]TraceCountMatch, 0, len(arr))
		for _, entry := range arr {
			m, ok := entry.(map[string]any)
			if !ok || m == nil {
				continue
			}
			tag, okTag := m["tag"].(string)
			if !okTag || tag == "" {
				continue
			}
			item := TraceCountMatch{Tag: tag}
			if s, ok := m["classes"].(string); ok && s != "" {
				item.Classes = s
			}
			if s, ok := m["text"].(string); ok && s != "" {
				item.Text = s
			}
			if s, ok := m["path"].(string); ok && s != "" {
				item.Path = s
			}
			if b, ok := m["inForm"].(bool); ok && b {
				item.InForm = true
			}
			matched = append(matched, item)
		}
		if len(matched) > 0 {
			out.Matched = matched
		}
	}
	if mt, ok := jsonStrictFloat(raw["matchedTotal"]); ok {
		v := int(mt)
		out.MatchedTotal = &v
	}
	if mf, ok := raw["matchedFrom"].(string); ok && (mf == "snapshot-targets" || mf == "selector-replay") {
		out.MatchedFrom = mf
	}
	if ur, ok := raw["unreadable"].(string); ok {
		switch ur {
		case "unsupported-selector", "no-snapshot", "count-mismatch", "browser-unavailable":
			out.Unreadable = ur
		}
	}
	return out
}

func parseLastAction(value any) *TraceLastAction {
	raw, ok := value.(map[string]any)
	if !ok || raw == nil {
		return nil
	}
	api, okAPI := raw["api"].(string)
	start, okStart := jsonFloat(raw["start"])
	if !okAPI || !okStart {
		return nil
	}
	out := &TraceLastAction{
		API:      api,
		Start:    start,
		Requests: []TraceRequest{},
	}
	if raw["end"] != nil {
		if end, ok := jsonFloat(raw["end"]); ok {
			out.End = &end
		}
	}
	if reqs, ok := raw["requests"].([]any); ok {
		for _, r := range reqs {
			if parsed := parseTraceRequest(r); parsed != nil {
				out.Requests = append(out.Requests, *parsed)
			}
		}
	}
	if s, ok := raw["pageBefore"].(string); ok {
		out.PageBefore = s
	}
	if s, ok := raw["pageAfter"].(string); ok {
		out.PageAfter = s
	}
	return out
}

func parseRepeated(value any) []TraceRequestRepeat {
	arr, ok := value.([]any)
	if !ok {
		return nil
	}
	var out []TraceRequestRepeat
	for _, entry := range arr {
		raw, ok := entry.(map[string]any)
		if !ok || raw == nil {
			continue
		}
		method, okM := raw["method"].(string)
		path, okP := raw["path"].(string)
		countF, okC := jsonFloat(raw["count"])
		if !okM || !okP || !okC || countF < 2 {
			continue
		}
		item := TraceRequestRepeat{
			Method: method,
			Path:   path,
			Count:  int(countF),
		}
		if st, ok := jsonFloat(raw["status"]); ok && st > 0 {
			item.Status = int(st)
		}
		if s, ok := raw["type"].(string); ok && s != "" {
			item.Type = s
		}
		if ms, ok := jsonFloat(raw["ms"]); ok && ms >= 0 {
			item.MS = &ms
		}
		out = append(out, item)
	}
	return out
}

// ParseTraceArtifacts parses `TRACE <json>` lines emitted by TraceArtifactsScript.
func ParseTraceArtifacts(stdout string) []TraceArtifact {
	out := []TraceArtifact{}
	for _, line := range strings.Split(stdout, "\n") {
		if !strings.HasPrefix(line, "TRACE ") {
			continue
		}
		var raw map[string]any
		if err := json.Unmarshal([]byte(line[len("TRACE "):]), &raw); err != nil || raw == nil {
			continue
		}
		artifact := TraceArtifact{
			Requests: []TraceRequest{},
			Console:  []string{},
			Actions:  []TraceAction{},
		}
		if s, ok := raw["spec"].(string); ok {
			artifact.Spec = s
		}
		if lineF, ok := jsonStrictFloat(raw["line"]); ok {
			artifact.Line = int(lineF)
		}
		if s, ok := raw["dir"].(string); ok && s != "" {
			artifact.Dir = s
		}
		if reqs, ok := raw["requests"].([]any); ok {
			for _, r := range reqs {
				if parsed := parseTraceRequest(r); parsed != nil {
					artifact.Requests = append(artifact.Requests, *parsed)
				}
			}
		}
		artifact.Lead = parseTraceRequest(raw["lead"])
		artifact.LastAction = parseLastAction(raw["lastAction"])
		if msgs, ok := raw["console"].([]any); ok {
			for _, m := range msgs {
				artifact.Console = append(artifact.Console, jsonString(m))
			}
		}
		if acts, ok := raw["actions"].([]any); ok {
			for _, a := range acts {
				m, ok := a.(map[string]any)
				if !ok || m == nil {
					continue
				}
				api, okAPI := m["api"].(string)
				start, okStart := jsonFloat(m["start"])
				if !okAPI || !okStart {
					continue
				}
				act := TraceAction{
					API:   api,
					Start: start,
				}
				if m["end"] != nil {
					if end, ok := jsonFloat(m["end"]); ok {
						act.End = &end
					}
				}
				if s, ok := m["context"].(string); ok {
					act.Context = s
				}
				if s, ok := m["pageId"].(string); ok {
					act.PageID = s
				}
				if s, ok := m["frameId"].(string); ok {
					act.FrameID = s
				}
				if s, ok := m["selector"].(string); ok && s != "" {
					act.Selector = s
				}
				if s, ok := m["value"].(string); ok {
					act.Value = s
				}
				artifact.Actions = append(artifact.Actions, act)
			}
		}
		if ocs, ok := raw["otherContexts"].([]any); ok {
			var others []TraceContextEvidence
			for _, c := range ocs {
				m, ok := c.(map[string]any)
				if !ok || m == nil {
					continue
				}
				ctxID, okID := m["context"].(string)
				if !okID {
					continue
				}
				ev := TraceContextEvidence{Context: ctxID, Requests: []TraceRequest{}}
				if reqs, ok := m["requests"].([]any); ok {
					for _, r := range reqs {
						if parsed := parseTraceRequest(r); parsed != nil {
							ev.Requests = append(ev.Requests, *parsed)
						}
					}
				}
				others = append(others, ev)
			}
			if len(others) > 0 {
				artifact.OtherContexts = others
			}
		}
		if b, ok := raw["unattributed"].(bool); ok && b {
			artifact.Unattributed = true
		}
		artifact.MissingText = parseMissingText(raw["missingText"])
		artifact.ReadContradiction = parseReadContradiction(raw["readContradiction"])
		artifact.HiddenBox = parseHiddenBox(raw["hiddenBox"])
		artifact.CountMismatch = parseCountMismatch(raw["countMismatch"])
		if rep := parseRepeated(raw["repeated"]); len(rep) > 0 {
			artifact.Repeated = rep
		}
		artifact.TimeoutTiming = parseTimeoutTiming(raw["timeoutTiming"])
		out = append(out, artifact)
	}
	return out
}

func traceWhereOf(item TraceArtifact) string {
	if item.Spec == "" {
		return "a failing test"
	}
	if item.Line > 0 {
		return fmt.Sprintf("%s:%d", item.Spec, item.Line)
	}
	return item.Spec
}

func runeSliceMax(s string, max int) (string, bool) {
	runes := []rune(s)
	if len(runes) <= max {
		return s, false
	}
	return string(runes[:max]), true
}

func traceBodyLine(text string, max int) string {
	oneLine := strings.TrimSpace(reWhitespaceCollapse.ReplaceAllString(text, " "))
	if cut, truncated := runeSliceMax(oneLine, max); truncated {
		return cut + "…"
	}
	return oneLine
}

func traceRequestLabel(method, path string) string {
	u := path
	if cut, truncated := runeSliceMax(path, TraceNoteURLChars); truncated {
		u = cut + "…"
	}
	return method + " " + u
}

func traceRequestLine(request TraceRequest) string {
	return traceRequestWithBody(request, TraceNoteGotChars)
}

func traceRequestWithBody(request TraceRequest, gotChars int) string {
	var status string
	if request.Status > 0 {
		status = strconv.Itoa(request.Status)
	} else if request.Failure != "" {
		status = fmt.Sprintf("no response (%s)", traceBodyLine(RedactSecrets(request.Failure), traceNoteFailureChars))
	} else {
		status = "no response"
	}
	var sb strings.Builder
	sb.WriteString(traceRequestLabel(request.Method, request.Path))
	sb.WriteString(" → ")
	sb.WriteString(status)
	if request.Sent != "" {
		sb.WriteString(" sent ")
		sb.WriteString(traceBodyLine(RedactSecrets(request.Sent), TraceNoteSentChars))
	}
	if request.Got != "" {
		sb.WriteString(" got ")
		sb.WriteString(traceBodyLine(RedactSecrets(request.Got), gotChars))
	}
	return sb.String()
}

func sameTracePath(a, b string) bool {
	split := func(p string) []string {
		var parts []string
		for _, s := range strings.Split(p, "/") {
			if s != "" {
				parts = append(parts, s)
			}
		}
		return parts
	}
	A := split(a)
	B := split(b)
	if len(A) != len(B) {
		return false
	}
	for i := range A {
		if A[i] != B[i] && !strings.HasPrefix(A[i], ":") && !strings.HasPrefix(B[i], ":") {
			return false
		}
	}
	return true
}

type traceNoteRequest struct {
	request TraceRequest
	count   int
	ms      *float64
}

func collapseTraceRequests(requests []TraceRequest, repeated []TraceRequestRepeat) []traceNoteRequest {
	type repInfo struct {
		count int
		ms    *float64
	}
	counts := make(map[string]repInfo, len(repeated))
	for _, group := range repeated {
		counts[group.Method+" "+group.Path] = repInfo{count: group.Count, ms: group.MS}
	}
	out := make([]traceNoteRequest, 0, len(requests))
	seen := make(map[string]int, len(requests))
	for _, req := range requests {
		key := req.Method + " " + req.Path
		if idx, ok := seen[key]; ok {
			if _, hasTraced := counts[key]; !hasTraced {
				out[idx].count++
			}
			continue
		}
		traced, hasTraced := counts[key]
		count := 1
		var ms *float64
		if hasTraced {
			if traced.count > 1 {
				count = traced.count
			}
			ms = traced.ms
		}
		seen[key] = len(out)
		out = append(out, traceNoteRequest{request: req, count: count, ms: ms})
	}
	return out
}

func formatThousands(n int) string {
	s := strconv.Itoa(n)
	neg := false
	if strings.HasPrefix(s, "-") {
		neg = true
		s = s[1:]
	}
	if len(s) <= 3 {
		if neg {
			return "-" + s
		}
		return s
	}
	var out []byte
	rem := len(s) % 3
	if rem > 0 {
		out = append(out, s[:rem]...)
	}
	for i := rem; i < len(s); i += 3 {
		if len(out) > 0 {
			out = append(out, ',')
		}
		out = append(out, s[i:i+3]...)
	}
	if neg {
		return "-" + string(out)
	}
	return string(out)
}

func traceShownRequest(shown traceNoteRequest, gotChars int) string {
	var line string
	if gotChars < 0 {
		line = traceRequestLine(shown.request)
	} else {
		line = traceRequestWithBody(shown.request, gotChars)
	}
	if shown.count <= 1 {
		return line
	}
	if shown.ms == nil {
		return fmt.Sprintf("%s ×%d", line, shown.count)
	}
	return fmt.Sprintf("%s ×%d (in %.1f s)", line, shown.count, *shown.ms/1000)
}

func requestLoopSentence(group TraceRequestRepeat, file string) string {
	where := "the component that fetches it."
	if file != "" {
		where = fmt.Sprintf("`%s`.", file)
	}
	return fmt.Sprintf(
		"`%s %s` was sent %s times in this test — a render loop: an effect whose dependency changes on every render (an object/array/function created in render, or state the effect itself sets) re-fetches forever; read %s",
		group.Method, group.Path, formatThousands(group.Count), where,
	)
}

func traceCallSiteOf(group TraceRequestRepeat, callSites []TraceCallSite) string {
	for _, site := range callSites {
		if site.Method == group.Method && site.Path == group.Path {
			return site.File
		}
	}
	for _, site := range callSites {
		if site.Method == group.Method && sameTracePath(site.Path, group.Path) {
			return site.File
		}
	}
	return ""
}

func traceRequestKey(request TraceRequest) string {
	return fmt.Sprintf("%s %s %d", request.Method, request.Path, request.Status)
}

func traceActionClock(item TraceArtifact, start float64) string {
	if len(item.Actions) == 0 || math.IsNaN(item.Actions[0].Start) || math.IsInf(item.Actions[0].Start, 0) || start < item.Actions[0].Start {
		return fmt.Sprintf("%d ms", int(math.Round(start)))
	}
	return fmt.Sprintf("+%.1f s", (start-item.Actions[0].Start)/1000)
}

func wrappedInData(text string) bool {
	var parsed any
	if err := json.Unmarshal([]byte(text), &parsed); err == nil {
		m, ok := parsed.(map[string]any)
		if !ok || len(m) != 1 {
			return false
		}
		_, hasData := m["data"]
		return hasData
	}
	return reWrappedDataPrefix.MatchString(strings.TrimSpace(text))
}

func traceRequestPath(request TraceRequest) string {
	raw := request.Path
	base, _ := url.Parse("http://trace.local")
	if parsed, err := base.Parse(raw); err == nil && parsed != nil {
		return parsed.Path
	}
	if idx := strings.IndexAny(raw, "?#"); idx >= 0 {
		return raw[:idx]
	}
	return raw
}

// IsStaticAssetRequest reports whether a request is one of the page shell's rather than the test's.
func IsStaticAssetRequest(request TraceRequest) bool {
	if request.Type == "document" {
		return false
	}
	if request.Type != "" && staticAssetTypes[request.Type] {
		return true
	}
	p := traceRequestPath(request)
	return reStaticAssetPath.MatchString(p) || reStaticAssetDir.MatchString(p) || reShellFilePath.MatchString(p)
}

func recordedRequestFailure(request TraceRequest) bool {
	failure := strings.TrimSpace(request.Failure)
	return failure != "" && !reRequestCancelled.MatchString(failure)
}

// FailedRequest reports whether a trace recorded a failed response or non-cancellation request error.
func FailedRequest(request TraceRequest) bool {
	if IsStaticAssetRequest(request) && request.Status == 404 {
		return false
	}
	return request.Status >= 400 || (request.Status <= 0 && recordedRequestFailure(request))
}

// UnansweredRequest reports whether a non-shell request recorded no response and no non-cancellation error.
func UnansweredRequest(request TraceRequest) bool {
	if IsStaticAssetRequest(request) {
		return false
	}
	return request.Status <= 0 && !recordedRequestFailure(request)
}

// StalledDocumentSubresource reports whether a document subresource (CSS/JS/assets) had no response or error.
func StalledDocumentSubresource(request TraceRequest) bool {
	if request.Status > 0 || request.Failure != "" {
		return false
	}
	if request.Type == "document" || request.Type == "font" || request.Type == "manifest" {
		return false
	}
	if reStaticAssetPath.MatchString(traceRequestPath(request)) {
		return false
	}
	return IsStaticAssetRequest(request)
}

func splitTraceLocation(location string) (string, int) {
	trimmed := strings.TrimPrefix(strings.TrimSpace(location), "./")
	m := reSplitLocation.FindStringSubmatch(trimmed)
	if m == nil {
		return trimmed, 0
	}
	n, _ := strconv.Atoi(m[2])
	return m[1], n
}

func sameLocationFile(left, right string) bool {
	return left == right || strings.HasSuffix(left, "/"+right) || strings.HasSuffix(right, "/"+left)
}

func repeatsEarlierFailure(item TraceArtifact, earlier []string) bool {
	if item.Spec == "" {
		return false
	}
	for _, location := range earlier {
		beforeFile, beforeLine := splitTraceLocation(location)
		if !sameLocationFile(item.Spec, beforeFile) {
			continue
		}
		if item.Line == 0 || beforeLine == 0 {
			return true
		}
		if beforeLine <= item.Line && item.Line-beforeLine <= recurrenceLineWindow {
			return true
		}
	}
	return false
}

func navigationMethod(operation string) string {
	if operation == "" {
		return ""
	}
	method := operation
	if idx := strings.LastIndex(operation, "."); idx >= 0 {
		method = operation[idx+1:]
	}
	if navigationOperations[method] {
		return method
	}
	return ""
}

func runFailureOf(item TraceArtifact, failures []TraceRunFailure) *TraceRunFailure {
	if item.Spec == "" {
		return nil
	}
	for i := range failures {
		f := &failures[i]
		if !sameLocationFile(item.Spec, f.Spec) {
			continue
		}
		if item.Line < f.Line {
			continue
		}
		if item.Line-f.Line <= recurrenceLineWindow {
			return f
		}
	}
	return nil
}

func failureWhereOf(item TraceArtifact, failures []TraceRunFailure) string {
	if item.Spec == "" {
		return traceWhereOf(item)
	}
	reported := runFailureOf(item, failures)
	if reported == nil {
		var sameFile []*TraceRunFailure
		for i := range failures {
			if sameLocationFile(item.Spec, failures[i].Spec) {
				sameFile = append(sameFile, &failures[i])
			}
		}
		if len(sameFile) == 1 {
			reported = sameFile[0]
		}
	}
	if reported == nil {
		return traceWhereOf(item)
	}
	if reported.Line > 0 {
		return fmt.Sprintf("%s:%d", reported.Spec, reported.Line)
	}
	return reported.Spec
}

type stalledNav struct {
	reported string
	wait     TraceAction
	assets   []TraceRequest
	budgetMS *float64
}

func requestCoversWait(request TraceRequest, wait TraceAction) bool {
	if request.StartedAt == nil {
		return false
	}
	return *request.StartedAt >= wait.Start-1
}

func stalledNavigation(item TraceArtifact, report TraceRunReport) *stalledNav {
	failure := runFailureOf(item, report.Failures)
	if failure == nil {
		return nil
	}
	method := navigationMethod(failure.Operation)
	if method == "" {
		return nil
	}
	var wait *TraceAction
	for i := range item.Actions {
		a := &item.Actions[i]
		if !strings.HasSuffix(a.API, "."+method) {
			continue
		}
		if wait == nil || a.Start > wait.Start {
			wait = a
		}
	}
	if wait == nil || wait.End != nil {
		return nil
	}
	var assets []TraceRequest
	for _, req := range item.Requests {
		if StalledDocumentSubresource(req) && requestCoversWait(req, *wait) {
			assets = append(assets, req)
		}
	}
	if len(assets) == 0 {
		return nil
	}
	rep := failure.Operation
	if rep == "" {
		rep = wait.API
	}
	return &stalledNav{reported: rep, wait: *wait, assets: assets, budgetMS: failure.BudgetMS}
}

func traceRowEvidence(item TraceArtifact, report TraceRunReport) bool {
	if item.HiddenBox != nil || item.CountMismatch != nil || len(item.Console) > 0 {
		return true
	}
	for _, req := range item.Requests {
		if !IsStaticAssetRequest(req) && !UnansweredRequest(req) {
			return true
		}
	}
	return stalledNavigation(item, report) != nil
}

func traceRowTier(item TraceArtifact, earlier []string, report TraceRunReport) int {
	for _, req := range item.Requests {
		if FailedRequest(req) {
			return 0
		}
	}
	if stalledNavigation(item, report) != nil {
		return 0
	}
	if repeatsEarlierFailure(item, earlier) {
		return 1
	}
	return 2
}

func navigationNeverFinished(item TraceArtifact) bool {
	for _, action := range item.Actions {
		if reGotoAction.MatchString(action.API) && action.End == nil {
			return true
		}
	}
	return false
}

type traceTransportFailure struct {
	err   string
	where string
}

func traceTransportFailureOf(items []TraceArtifact) *traceTransportFailure {
	for _, item := range items {
		var doc *TraceRequest
		for i := range item.Requests {
			if item.Requests[i].Type == "document" {
				doc = &item.Requests[i]
				break
			}
		}
		for _, req := range item.Requests {
			if recordedRequestFailure(req) && reNetworkError.MatchString(req.Failure) {
				errCode := reNetworkError.FindString(req.Failure)
				if errCode == "" {
					errCode = req.Failure
				}
				return &traceTransportFailure{err: errCode, where: req.Path}
			}
		}
		for _, line := range item.Console {
			if errCode := reNetworkError.FindString(line); errCode != "" && !reRequestCancelled.MatchString(errCode) {
				where := "the page"
				if doc != nil {
					where = doc.Path
				} else if len(item.Requests) > 0 {
					where = item.Requests[0].Path
				}
				return &traceTransportFailure{err: errCode, where: where}
			}
		}
	}
	return nil
}

type missingAPIPrefixRequest struct {
	method string
	path   string
	prefix string
}

func sameOriginPath(request TraceRequest) string {
	raw := request.Path
	if idx := strings.IndexAny(raw, "?#"); idx >= 0 {
		raw = raw[:idx]
	}
	if !strings.HasPrefix(raw, "/") || raw == "/" {
		return ""
	}
	return strings.TrimRight(raw, "/")
}

func isAPIPath(path string, prefixes []string) bool {
	list := prefixes
	if len(list) == 0 {
		list = []string{defaultAPIPrefix}
	}
	for _, prefix := range list {
		base := strings.TrimSuffix(prefix, "/")
		if path == base || strings.HasPrefix(path, base+"/") {
			return true
		}
	}
	return false
}

type unansweredAPIRequest struct {
	method string
	path   string
	count  int
}

func failedAPIRequests(items []TraceArtifact, apiPrefixes []string) []unansweredAPIRequest {
	groups := make(map[string]int)
	var out []unansweredAPIRequest
	for _, item := range items {
		seen := make(map[string]bool)
		all := make([]TraceRequest, 0, len(item.Requests))
		all = append(all, item.Requests...)
		if item.LastAction != nil {
			all = append(all, item.LastAction.Requests...)
		}
		for _, req := range all {
			if req.Status > 0 || !FailedRequest(req) {
				continue
			}
			p := sameOriginPath(req)
			if p == "" || !isAPIPath(p, apiPrefixes) {
				continue
			}
			key := req.Method + " " + p
			if seen[key] {
				continue
			}
			seen[key] = true
			if idx, ok := groups[key]; ok {
				out[idx].count++
			} else {
				groups[key] = len(out)
				out = append(out, unansweredAPIRequest{method: req.Method, path: p, count: 1})
			}
		}
	}
	return out
}

func navigationTimedOut(item TraceArtifact, failures []TraceRunFailure) bool {
	f := runFailureOf(item, failures)
	return f != nil && navigationMethod(f.Operation) != ""
}

func serverSilentReading(requests []unansweredAPIRequest, navigations int, capital bool) string {
	limit := len(requests)
	if limit > 3 {
		limit = 3
	}
	shown := make([]string, 0, limit)
	for i := 0; i < limit; i++ {
		r := requests[i]
		if r.count > 1 {
			shown = append(shown, fmt.Sprintf("%s %s ×%d", r.method, r.path, r.count))
		} else {
			shown = append(shown, fmt.Sprintf("%s %s", r.method, r.path))
		}
	}
	more := ""
	if len(requests) > len(shown) {
		more = fmt.Sprintf(" and %d more", len(requests)-len(shown))
	}
	var parts []string
	if len(requests) > 0 {
		noun := "requests"
		if len(requests) == 1 {
			noun = "request"
		}
		asked := fmt.Sprintf("%d API %s failed without a response", len(requests), noun)
		if len(shown) > 0 {
			asked += fmt.Sprintf(" (%s%s)", strings.Join(shown, ", "), more)
		}
		parts = append(parts, asked)
	}
	if navigations > 0 {
		noun := "loads"
		if navigations == 1 {
			noun = "load"
		}
		parts = append(parts, fmt.Sprintf("%d page %s never finished", navigations, noun))
	}
	lead := "the"
	if capital {
		lead = "The"
	}
	return fmt.Sprintf(
		"%s trace recorded incomplete requests or page loads: %s. This does not identify whether the cause is in the server, network, or browser.",
		lead, strings.Join(parts, " and "),
	)
}

func credentialExchangeBody(sent string) bool {
	if sent == "" {
		return false
	}
	text, _ := runeSliceMax(sent, MaxTracedBodyChars)
	if !reCredField.MatchString(text) {
		return false
	}
	return reCredIdentity.MatchString(text) || reCredGrantField.MatchString(text)
}

// IsCredentialExchangePath reports whether a request path asks the app to mint a credential.
func IsCredentialExchangePath(path string, authEndpoints []string) bool {
	clean := path
	if idx := strings.IndexAny(clean, "?#"); idx >= 0 {
		clean = clean[:idx]
	}
	clean = strings.TrimRight(clean, "/")
	if clean == "" {
		return false
	}
	for _, endpoint := range authEndpoints {
		named := "/" + strings.Trim(endpoint, "/")
		if len(named) > 1 && (clean == named || strings.HasSuffix(clean, named)) {
			return true
		}
	}
	return reCredExchangePath.MatchString(clean)
}

func isCredentialExchange(request TraceRequest, authEndpoints []string) bool {
	if request.Method != "POST" {
		return false
	}
	p := sameOriginPath(request)
	if p == "" {
		return false
	}
	if IsCredentialExchangePath(p, authEndpoints) {
		return true
	}
	return credentialExchangeBody(request.Sent)
}

type traceSignInEvidence struct {
	request TraceRequest
	kind    string
	prior   bool
}

type authRefusalContext struct {
	where      string
	signIn     *traceSignInEvidence
	pageBefore string
	pageAfter  string
	lastAction string
}

func sameRequestRecord(left, right TraceRequest) bool {
	if left.Method != right.Method || left.Path != right.Path || left.Status != right.Status {
		return false
	}
	if left.StartedAt == nil && right.StartedAt == nil {
		return true
	}
	if left.StartedAt == nil || right.StartedAt == nil {
		return false
	}
	return *left.StartedAt == *right.StartedAt
}

func signInEvidenceFor(item TraceArtifact, request TraceRequest, authEndpoints []string) *traceSignInEvidence {
	var candidates []TraceRequest
	if item.LastAction != nil {
		candidates = append(candidates, item.LastAction.Requests...)
	}
	candidates = append(candidates, item.Requests...)
	for _, candidate := range candidates {
		if sameRequestRecord(candidate, request) {
			continue
		}
		if request.Context != "" && candidate.Context != "" && candidate.Context != request.Context {
			continue
		}
		if candidate.StartedAt != nil && request.StartedAt != nil {
			if *candidate.StartedAt >= *request.StartedAt {
				continue
			}
			if candidate.SentAuthorization {
				c := candidate
				return &traceSignInEvidence{request: c, kind: "authorization", prior: true}
			}
			if candidate.Status >= 200 && candidate.Status < 300 && isCredentialExchange(candidate, authEndpoints) {
				c := candidate
				return &traceSignInEvidence{request: c, kind: "exchange", prior: true}
			}
			continue
		}
		if candidate.SentAuthorization {
			c := candidate
			return &traceSignInEvidence{request: c, kind: "authorization", prior: false}
		}
		if candidate.Status >= 200 && candidate.Status < 300 && isCredentialExchange(candidate, authEndpoints) {
			c := candidate
			return &traceSignInEvidence{request: c, kind: "exchange", prior: false}
		}
	}
	return nil
}

func signInEvidenceLine(evidence traceSignInEvidence) string {
	status := ""
	if evidence.request.Status > 0 {
		status = fmt.Sprintf(" → %d", evidence.request.Status)
	}
	when := ""
	if evidence.prior {
		when = " before this request"
	}
	if evidence.kind == "exchange" {
		return fmt.Sprintf("`%s%s` is a sign-in this browser context completed%s",
			traceRequestLabel(evidence.request.Method, evidence.request.Path), status, when)
	}
	return fmt.Sprintf("the client attached an `Authorization` header to `%s` in this browser context%s",
		traceRequestLabel(evidence.request.Method, evidence.request.Path), when)
}

func routeGuardSentence(ctx authRefusalContext) string {
	if ctx.pageAfter == "" || ctx.lastAction == "" {
		return ""
	}
	if !reNavigationAction.MatchString(ctx.lastAction) {
		return ""
	}
	where := " The test’s last action"
	if ctx.where != "" {
		where = fmt.Sprintf(" In `%s` the last action", ctx.where)
	}
	moved := fmt.Sprintf("stayed at %s", ctx.pageAfter)
	if ctx.pageBefore != "" && ctx.pageBefore != ctx.pageAfter {
		moved = fmt.Sprintf("moved from %s to %s", ctx.pageBefore, ctx.pageAfter)
	}
	return fmt.Sprintf(
		"%s was `%s` and the page %s. If the assertion waits for a redirect (a `toHaveURL` after visiting a protected route), the missing step is that route’s guard: read where the page or router redirects a visitor with no stored session for that path, not the HTTP client.",
		where, ctx.lastAction, moved,
	)
}

func authRefusalSentence(request TraceRequest, unbondedClient bool, authEndpoints []string, ctx authRefusalContext) string {
	label := traceRequestLabel(request.Method, request.Path)
	where := ""
	if ctx.where != "" {
		where = fmt.Sprintf("In `%s`, ", ctx.where)
	}
	evidence := ctx.signIn
	carried := "with an `Authorization` header"
	if request.Authorization != "" {
		carried = fmt.Sprintf("with `Authorization: %s …`", request.Authorization)
	}
	if isCredentialExchange(request, authEndpoints) {
		got := ""
		if request.Got != "" {
			got = " got " + traceBodyLine(RedactSecrets(request.Got), TraceNoteGotChars)
		}
		return fmt.Sprintf(
			"The browser sent `%s`%s and the API answered %d — this is a credential exchange (a login/registration/token endpoint), so the client is not expected to attach a token: the credentials were rejected. Check that the account the test logs in with was created on THIS app — the same database and origin this run drives; a user seeded somewhere else is unknown here — and read the response body’s `errors` (a login answers 401 `{\"errors\":{\"credentials\":[\"invalid\"]}}` for a wrong email/password or a user that does not exist here).",
			label, got, request.Status,
		)
	}
	unbonded := ""
	if unbondedClient {
		unbonded = " The page logged `no client is bonded` — something called `getClient()` from `@molecule/app-http` before `setupHttpDefault()` ran and kept that fallback client; in `app/src/bonds/index.ts` call `setupHttpDefault()` before `setupAuthDefault()`, and read the client per request instead of capturing it at setup."
	}
	if request.Status == 403 {
		if request.SentAuthorization {
			return fmt.Sprintf(
				"The browser sent `%s` %s and the API answered 403 — the token was accepted but this user may not do it: read the route’s role/permission check in your own source, and the account the session belongs to.",
				label, carried,
			)
		}
		if evidence != nil {
			return fmt.Sprintf(
				"%sthe browser sent `%s` with no `Authorization` header and this context had already signed in — %s — so a token existed and this request did not carry it: check that the request goes through the app’s HTTP client that the auth bond configures, and that the token is stored where the client reads it. If the request did carry one, the route refuses this user: read the route’s role/permission check in your own source.%s",
				where, label, signInEvidenceLine(*evidence), unbonded,
			)
		}
		return fmt.Sprintf(
			"%sthe browser sent `%s` and the API answered 403 — the request carried no `Authorization` header, so the route refused it without a viewer. If this test is signed out, that refusal is expected: inspect the page's redirect/guard instead. Diagnose token attachment only if this same page/context had completed sign-in or held a restored session before this request; otherwise read the route’s role/permission check in your own source.%s%s",
			where, label, routeGuardSentence(ctx), unbonded,
		)
	}
	if request.SentAuthorization {
		return fmt.Sprintf(
			"The browser sent `%s` %s and the API refused it: the token was sent and rejected — the scheme (the client’s `authScheme`, e.g. `Token` vs `Bearer`) or the token’s issuer differs from what the server verifies; read the verify middleware this route reaches.",
			label, carried,
		)
	}
	cookieClause := ""
	if request.SentCookie {
		cookieClause = " The request did carry a `Cookie` header, so if this app signs in with a session cookie that is the credential the server did not accept. "
	}
	if evidence != nil {
		return fmt.Sprintf(
			"%sthe browser sent `%s` with no `Authorization` header, and this context had already signed in — %s — so the token exists and this request did not carry it. In the HTTP bond, register `setAuthTokenSource(() => <your existing synchronous in-memory token getter>)` before requests run, and update that same source on sign-in, session restore and sign-out. Do not initialize a second auth client to obtain another token: the getter must return the real token synchronously (`null` when signed out), with the stored session restored before protected requests.%s%s",
			where, label, signInEvidenceLine(*evidence), cookieClause, unbonded,
		)
	}
	return fmt.Sprintf(
		"This request carried no `Authorization` header and the API answered %d. If this test is signed out, that refusal is expected: inspect the page's redirect/guard instead. Diagnose token attachment only if this same page/context had completed sign-in or held a restored session before this request.%s%s%s",
		request.Status, routeGuardSentence(ctx), cookieClause, unbonded,
	)
}

func isLogoutRequest(request TraceRequest) bool {
	if request.Method != "POST" {
		return false
	}
	return reLogoutPath.MatchString(traceRequestPath(request))
}

func logoutIgnoredSentence(request TraceRequest, pageURL string) string {
	where := "The page"
	if pageURL != "" {
		where = fmt.Sprintf("`%s`", pageURL)
	}
	return fmt.Sprintf(
		"The %d on `%s` is ignored by the auth client — `logout()` catches that call and clears the session in `finally` (`@molecule/app-auth`), so the request is not what broke the test and the API is not the fix; do not add or change a logout route. %s stayed on the same URL: the page has to navigate itself after `logout()` (call `navigate('/')`, or the route the suite waits for) in the handler that signs out.",
		request.Status, traceRequestLabel(request.Method, request.Path), where,
	)
}

func authRefusalAdvice(items []TraceArtifact, authEndpoints []string, failures []TraceRunFailure) string {
	var sentences []string
	seen := make(map[string]bool)
	unbondedClient := false
	for _, item := range items {
		for _, line := range item.Console {
			if strings.Contains(line, "no client is bonded") {
				unbondedClient = true
				break
			}
		}
		if unbondedClient {
			break
		}
	}
	for _, item := range items {
		for _, req := range item.Requests {
			if req.Status != 401 && req.Status != 403 {
				continue
			}
			if sameOriginPath(req) == "" {
				continue
			}
			if isLogoutRequest(req) {
				continue
			}
			exchange := isCredentialExchange(req, authEndpoints)
			var signIn *traceSignInEvidence
			if !exchange && !req.SentAuthorization {
				signIn = signInEvidenceFor(item, req, authEndpoints)
			}
			schemeKey := "none"
			if exchange {
				schemeKey = "exchange"
			} else if req.SentAuthorization {
				if req.Authorization != "" {
					schemeKey = req.Authorization
				} else {
					schemeKey = "header"
				}
			}
			cookieKey := ""
			if req.SentCookie {
				cookieKey = "cookie"
			}
			signInKey := "unverified"
			if signIn != nil {
				signInKey = "signed-in:" + signIn.kind
			}
			key := fmt.Sprintf("%d %s %s %s", req.Status, schemeKey, cookieKey, signInKey)
			if seen[key] {
				continue
			}
			seen[key] = true
			ctx := authRefusalContext{signIn: signIn}
			if item.Spec != "" {
				ctx.where = failureWhereOf(item, failures)
			}
			if item.LastAction != nil {
				ctx.pageBefore = item.LastAction.PageBefore
				ctx.pageAfter = item.LastAction.PageAfter
				ctx.lastAction = item.LastAction.API
			}
			sentences = append(sentences, authRefusalSentence(req, unbondedClient, authEndpoints, ctx))
			if len(sentences) == 2 {
				return " " + strings.Join(sentences, " ")
			}
		}
	}
	if len(sentences) == 0 {
		return ""
	}
	return " " + strings.Join(sentences, " ")
}

func tracedAPIPrefixes(items []TraceArtifact) []string {
	var paths []string
	for _, item := range items {
		for _, req := range item.Requests {
			if p := sameOriginPath(req); p != "" {
				paths = append(paths, p)
			}
		}
	}
	set := make(map[string]bool)
	for _, longer := range paths {
		for _, shorter := range paths {
			if longer == shorter || len(shorter) < 2 || !strings.HasSuffix(longer, shorter) {
				continue
			}
			prefix := longer[:len(longer)-len(shorter)]
			if reOneSegmentPrefix.MatchString(prefix) {
				set[prefix] = true
			}
		}
	}
	out := make([]string, 0, len(set))
	for p := range set {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

func knownAPIPrefixes(items []TraceArtifact, apiPrefixes []string) []string {
	seen := make(map[string]bool)
	var out []string
	add := func(raw string) {
		p := "/" + strings.Trim(raw, "/")
		if p == "/" || seen[p] {
			return
		}
		seen[p] = true
		out = append(out, p)
	}
	for _, p := range apiPrefixes {
		add(p)
	}
	for _, p := range tracedAPIPrefixes(items) {
		add(p)
	}
	return out
}

type foreignOriginRequest struct {
	origin  string
	prefix  string
	request TraceRequest
}

func foreignOriginAPIRequests(items []TraceArtifact, apiPrefixes []string) []foreignOriginRequest {
	prefixes := knownAPIPrefixes(items, apiPrefixes)
	if len(prefixes) == 0 {
		return nil
	}
	var out []foreignOriginRequest
	seen := make(map[string]bool)
	for _, item := range items {
		for _, req := range item.Requests {
			if !reAbsoluteURL.MatchString(req.Path) {
				continue
			}
			parsed, err := url.Parse(req.Path)
			if err != nil || parsed.Scheme == "" || parsed.Host == "" {
				continue
			}
			origin := parsed.Scheme + "://" + parsed.Host
			matchedPrefix := ""
			for _, one := range prefixes {
				if parsed.Path == one || strings.HasPrefix(parsed.Path, one+"/") {
					matchedPrefix = one
					break
				}
			}
			if matchedPrefix == "" {
				continue
			}
			key := origin + matchedPrefix
			if seen[key] {
				continue
			}
			seen[key] = true
			out = append(out, foreignOriginRequest{origin: origin, prefix: matchedPrefix, request: req})
		}
	}
	return out
}

func appOriginOfTarget(target string) string {
	text := strings.TrimSpace(target)
	if reAbsoluteURL.MatchString(text) {
		if parsed, err := url.Parse(text); err == nil && parsed.Scheme != "" && parsed.Host != "" {
			return parsed.Scheme + "://" + parsed.Host
		}
		return ""
	}
	if reHostPortTarget.MatchString(text) {
		if parsed, err := url.Parse("https://" + text); err == nil && parsed.Host != "" {
			return "https://" + parsed.Host
		}
	}
	return ""
}

func foreignOriginSentence(found foreignOriginRequest, target string) string {
	appOrigin := appOriginOfTarget(target)
	where := "this app’s origin"
	apiBaseOrigin := "<this app’s origin>"
	if appOrigin != "" {
		where = appOrigin
		apiBaseOrigin = appOrigin
	}
	apiBase := apiBaseOrigin + found.prefix
	return fmt.Sprintf(
		"The suite’s setup ran against %s, not this app (`%s`) — its set-up/API traffic went to another origin while this app serves its own API at `%s` on %s. Set `API_BASE=%s` on the run — the supplied suite reads it (verify the variable name in the suite’s own helpers before writing it) — so the rows it creates are in the database this app reads.\n\n",
		found.origin, traceRequestLabel(found.request.Method, found.request.Path), found.prefix, where, apiBase,
	)
}

func missingAPIPrefixRequests(items []TraceArtifact, apiPrefixes []string) []missingAPIPrefixRequest {
	known := knownAPIPrefixes(items, apiPrefixes)
	if len(known) == 0 {
		return nil
	}
	var out []missingAPIPrefixRequest
	seen := make(map[string]bool)
	for _, item := range items {
		for _, req := range item.Requests {
			if req.Status != 404 || req.Type == "document" || !FailedRequest(req) {
				continue
			}
			p := sameOriginPath(req)
			if p == "" {
				continue
			}
			hasPrefix := false
			for _, prefix := range known {
				if p == prefix || strings.HasPrefix(p, prefix+"/") {
					hasPrefix = true
					break
				}
			}
			if hasPrefix {
				continue
			}
			key := req.Method + " " + p
			if seen[key] {
				continue
			}
			seen[key] = true
			out = append(out, missingAPIPrefixRequest{method: req.Method, path: p, prefix: known[0]})
		}
	}
	return out
}

func missingAPIPrefixSentence(req missingAPIPrefixRequest) string {
	return fmt.Sprintf(
		"`%s %s` → 404: this request went to `%s` without the `%s` prefix — the HTTP client's base URL is not set: is `setupProviders()` (which runs the HTTP bond setup) called in `main.tsx`?",
		req.method, req.path, req.path, req.prefix,
	)
}

func missingTextSentence(missing TraceMissingText) string {
	if !missing.Dropped {
		return fmt.Sprintf("The response %s %s contained \"%s\".", missing.Method, missing.Path, missing.Text)
	}
	return fmt.Sprintf(
		"The API returned \"%s\" (in %s %s), but the page did not render it — the page drops it before rendering (a slice/filter/limit in the component that renders that list); find where that response is mapped.",
		missing.Text, missing.Method, missing.Path,
	)
}

func fieldNameOf(selector string) string {
	if m := reFieldNameDouble.FindStringSubmatch(selector); m != nil {
		return m[1]
	}
	if m := reFieldNameSingle.FindStringSubmatch(selector); m != nil {
		return m[1]
	}
	if m := reFieldNameBare.FindStringSubmatch(selector); m != nil {
		return m[1]
	}
	return ""
}

func bodyCarriesEmptyField(sent, key string) bool {
	var parsed any
	if err := json.Unmarshal([]byte(sent), &parsed); err != nil {
		return false
	}
	var read func(value any, level int) *bool
	read = func(value any, level int) *bool {
		if level > 4 || value == nil {
			return nil
		}
		switch v := value.(type) {
		case []any:
			for _, item := range v {
				if found := read(item, level+1); found != nil {
					return found
				}
			}
			return nil
		case map[string]any:
			if val, ok := v[key]; ok {
				res := val == nil || val == ""
				return &res
			}
			for _, nested := range v {
				if found := read(nested, level+1); found != nil {
					return found
				}
			}
			return nil
		default:
			return nil
		}
	}
	res := read(parsed, 0)
	return res != nil && *res
}

type formResetEvidence struct {
	value    string
	selector string
	field    string
	request  TraceRequest
}

func formResetOf(item TraceArtifact) *formResetEvidence {
	var requests []TraceRequest
	if item.LastAction != nil {
		requests = append(requests, item.LastAction.Requests...)
	}
	requests = append(requests, item.Requests...)
	for _, action := range item.Actions {
		if action.Selector == "" || action.Value == "" {
			continue
		}
		field := fieldNameOf(action.Selector)
		if field == "" {
			continue
		}
		var next *TraceRequest
		for i := range requests {
			req := &requests[i]
			if !reWriteHTTPMethod.MatchString(req.Method) || req.Sent == "" {
				continue
			}
			if req.StartedAt != nil && *req.StartedAt < action.Start {
				continue
			}
			if action.PageID != "" && req.PageID != "" && action.PageID != req.PageID {
				continue
			}
			if !bodyCarriesEmptyField(req.Sent, field) {
				continue
			}
			earlier := next == nil || (req.StartedAt != nil && (next.StartedAt == nil || *req.StartedAt < *next.StartedAt))
			if earlier {
				next = req
			}
		}
		if next != nil {
			return &formResetEvidence{
				value:    action.Value,
				selector: action.Selector,
				field:    field,
				request:  *next,
			}
		}
	}
	return nil
}

func formResetSentence(reset formResetEvidence) string {
	return fmt.Sprintf(
		"The test typed \"%s\" into %s, but %s sent \"%s\": \"\" — the form's state was reset after typing (an effect re-seeding the form from data that changed identity ran again after the test typed). Seed the form once, not every time that data changes.",
		reset.value, reset.selector, traceRequestLabel(reset.request.Method, reset.request.Path), reset.field,
	)
}

func readContradictionSentence(c TraceReadContradiction) string {
	return fmt.Sprintf(
		"The server answered `%s`: %t to %s and `%s`: %t to %s — the read route does not see the viewer (a missing auth/optional-auth middleware on that route, or a different user); check the route's middleware, not the page.",
		c.Field, c.WriteValue, traceRequestLabel(c.Write.Method, c.Write.Path),
		c.Field, c.ReadValue, traceRequestLabel(c.Read.Method, c.Read.Path),
	)
}

func sfntVersionIsHTML(reason string) bool {
	m := reInvalidSfntVersion.FindStringSubmatch(reason)
	if m == nil {
		return false
	}
	v, err := strconv.ParseUint(m[1], 10, 32)
	if err != nil {
		return false
	}
	return byte((v>>24)&0xff) == '<'
}

func traceConsoleLine(text string) string {
	normalized := strings.TrimSpace(reWhitespaceCollapse.ReplaceAllString(text, " "))
	m := reFontDecodeFailure.FindStringSubmatch(normalized)
	if m == nil {
		return normalized
	}
	if !sfntVersionIsHTML(m[2]) {
		return normalized
	}
	return fmt.Sprintf("%s answered the app's index.html, not a font — the file is missing from `app/public/` (or the asset import); copy/import it", m[1])
}

func imageMarkup(img TraceHiddenBoxImage) string {
	var attrs []string
	if img.Src != "" {
		attrs = append(attrs, fmt.Sprintf(`src="%s"`, img.Src))
	}
	if img.Alt != "" {
		attrs = append(attrs, fmt.Sprintf(`alt="%s"`, img.Alt))
	}
	if img.Width != "" {
		attrs = append(attrs, fmt.Sprintf(`width="%s"`, img.Width))
	}
	if img.Height != "" {
		attrs = append(attrs, fmt.Sprintf(`height="%s"`, img.Height))
	}
	if img.ClassName != "" {
		attrs = append(attrs, fmt.Sprintf(`class="%s"`, img.ClassName))
	}
	if img.Style != "" {
		attrs = append(attrs, fmt.Sprintf(`style="%s"`, img.Style))
	}
	if len(attrs) > 0 {
		return "<img " + strings.Join(attrs, " ") + ">"
	}
	return "<img>"
}

// HiddenBoxNote returns the diagnostic sentence when a visibility failure resolved to a hidden/zero-size box.
func HiddenBoxNote(items []TraceArtifact) string {
	var box *TraceHiddenBox
	for i := range items {
		if items[i].HiddenBox != nil {
			box = items[i].HiddenBox
			break
		}
	}
	if box == nil {
		return ""
	}
	element := fmt.Sprintf("`%s`", box.Locator)
	if box.Style != "" && reHidingRule.MatchString(box.Style) {
		return fmt.Sprintf(
			"%s resolved but Playwright calls it hidden: its own inline style sets `%s`. Remove that declaration (or the rule that sets it) so the element has a box.",
			element, box.Style,
		)
	}
	if box.Image != nil {
		shown := imageMarkup(*box.Image)
		sized := box.Image.ClassName != "" || (box.Image.Style != "" && reImageSizeRule.MatchString(box.Image.Style))
		if sized {
			rule := "its inline size"
			if box.Image.ClassName != "" {
				rule = fmt.Sprintf("`%s`", box.Image.ClassName)
			}
			return fmt.Sprintf(
				"%s resolved but Playwright calls it hidden: its box has no size, and its only content is %s. That image declares a size (%s), so the rule is not applying on this page — check that the stylesheet defining it is actually loaded (a supplied theme has to be linked in index.html, not only imported) and that the class name is spelled the way the theme defines it.",
				element, shown, rule,
			)
		}
		return fmt.Sprintf(
			"%s resolved but Playwright calls it hidden: the element's box is empty, and its only content is %s — an image with no CSS size. An <img> takes its size from CSS or from the file; an SVG that declares only a viewBox has no intrinsic size, and a width/height ATTRIBUTE loses to any stylesheet rule (Tailwind's preflight, which the scaffold's index.css imports, sets img { max-width: 100%%; height: auto }). Give the image a CSS width/height — a class the supplied theme already defines for it, or style={{ height: … }} — rather than changing the SVG or rasterising it to PNG.",
			element, shown,
		)
	}
	if box.Empty {
		return fmt.Sprintf(
			"%s resolved but Playwright calls it hidden: the element has no text and no children, so its box has zero size. Give it content or an explicit width/height.",
			element,
		)
	}
	return ""
}

func countMatchSentence(match TraceCountMatch) string {
	classes := ""
	if match.Classes != "" {
		fields := strings.Fields(match.Classes)
		if len(fields) > 0 {
			classes = "." + strings.Join(fields, ".")
		}
	}
	text := ""
	if match.Text != "" {
		text = fmt.Sprintf(` "%s"`, match.Text)
	}
	var whereParts []string
	if match.Path != "" {
		whereParts = append(whereParts, fmt.Sprintf("in `%s`", match.Path))
	}
	if match.InForm {
		whereParts = append(whereParts, "inside a form")
	}
	where := ""
	if len(whereParts) > 0 {
		where = fmt.Sprintf(" (%s)", strings.Join(whereParts, ", "))
	}
	return fmt.Sprintf("`%s%s`%s%s", match.Tag, classes, text, where)
}

// CountMismatchSentence formats one failing locator count assertion with its matched elements or failure reason.
func CountMismatchSentence(mismatch TraceCountMismatch) string {
	verb := "were"
	if mismatch.Expected == 1 {
		verb = "was"
	}
	counted := fmt.Sprintf("the failing assertion counted `%s`: %d matched where %d %s expected",
		mismatch.Locator, mismatch.Received, mismatch.Expected, verb)
	if len(mismatch.Matched) > 0 && mismatch.MatchedTotal != nil {
		total := *mismatch.MatchedTotal
		extra := total - len(mismatch.Matched)
		var how string
		if mismatch.MatchedFrom == "snapshot-targets" {
			noun := "matches"
			if total == 1 {
				noun = "match"
			}
			how = fmt.Sprintf("the trace's failure snapshot marks the assertion's %d %s", total, noun)
		} else {
			how = fmt.Sprintf("the selector replayed against the trace's failure snapshot matched %d", total)
		}
		rendered := make([]string, len(mismatch.Matched))
		for i, m := range mismatch.Matched {
			rendered[i] = countMatchSentence(m)
		}
		tail := ""
		if extra > 0 {
			tail = fmt.Sprintf("; and %d more", extra)
		}
		return fmt.Sprintf("%s; %s: %s%s", counted, how, strings.Join(rendered, "; "), tail)
	}
	switch mismatch.Unreadable {
	case "unsupported-selector":
		return counted + ". The trace records the locator and the count but not the elements it selected (a browser's own CSS query cannot express that locator for the failure snapshot), so read that helper's selector against the page yourself"
	case "browser-unavailable":
		return counted + ". The failure snapshot could not be replayed because the project's Playwright module or the recorded browser's executable was not available, so the matched elements are not named — read that helper's selector against the page yourself"
	case "count-mismatch":
		return counted + ". The failure snapshot's DOM replayed to a different count, so it is not evidence for this assertion and the matched elements are not named"
	default:
		return counted + ". The trace recorded no readable DOM snapshot at the failure, so the matched elements are not named"
	}
}

// CountMismatchNote returns the summary advice when every traced failure is a locator count mismatch.
func CountMismatchNote(items []TraceArtifact) string {
	if len(items) == 0 {
		return ""
	}
	for _, item := range items {
		if item.CountMismatch == nil {
			return ""
		}
	}
	return "No listed request failed — none got a 4xx/5xx or a network error. Every failure here is a COUNT over a locator, and each row names the locator the trace recorded and the elements its failure snapshot held. Read the extra element and the selector before changing the request or the API: a match that sits inside another element (a form, a wrapper) is the selector reaching it, not the list rendering it."
}

// FailureTraceNote formats the diagnostic note for a failed Playwright run from its parsed traces.
func FailureTraceNote(
	items []TraceArtifact,
	target string,
	earlierFailures []string,
	apiPrefixes []string,
	report *TraceRunReport,
) string {
	rep := TraceRunReport{}
	if report != nil {
		rep = *report
	}
	failures := rep.Failures

	var timed []TraceArtifact
	var untimed []TraceArtifact
	for _, item := range items {
		if item.TimeoutTiming != nil {
			timed = append(timed, item)
		} else {
			untimed = append(untimed, item)
		}
	}
	if len(timed) > 0 {
		limit := len(timed)
		if limit > MaxTraceNoteTests {
			limit = MaxTraceNoteTests
		}
		lines := make([]string, 0, limit)
		for i := 0; i < limit; i++ {
			item := timed[i]
			timing := item.TimeoutTiming
			slowestParts := make([]string, 0, len(timing.Slowest))
			for _, r := range timing.Slowest {
				slowestParts = append(slowestParts, fmt.Sprintf(
					"`%s` → %d: %.2f s waiting for the response (%.2f s total)",
					RedactSecrets(traceRequestLabel(r.Method, r.Path)), r.Status, r.WaitMS/1000, r.TotalMS/1000,
				))
			}
			lines = append(lines, fmt.Sprintf(
				"`%s` hit its whole-test timeout. Its browser record shows %.2f s of its %.2f s budget waiting for server responses (overlapping waits counted once). Slowest requests: %s. Re-run only the timed-out tests against the same build and URL with the suite’s normal settings before changing the app. Do not remove a session hold or service worker to fix this server wait. These response clocks include network and server queueing; they do not identify server CPU time or prove the app is correct.",
				failureWhereOf(item, failures), timing.ResponseWaitMS/1000, timing.BudgetMS/1000, strings.Join(slowestParts, "; "),
			))
		}
		timingNote := strings.Join(lines, "\n")
		other := FailureTraceNote(untimed, target, earlierFailures, apiPrefixes, report)
		if other == "" {
			return timingNote
		}
		return timingNote + "\n\n" + other
	}

	var candidates []TraceArtifact
	for _, item := range items {
		if traceRowEvidence(item, rep) {
			candidates = append(candidates, item)
		}
	}
	if len(candidates) == 0 {
		return ""
	}
	type rankedItem struct {
		item  TraceArtifact
		index int
		tier  int
	}
	ranked := make([]rankedItem, len(candidates))
	for i, item := range candidates {
		ranked[i] = rankedItem{item: item, index: i, tier: traceRowTier(item, earlierFailures, rep)}
	}
	sort.Slice(ranked, func(i, j int) bool {
		if ranked[i].tier != ranked[j].tier {
			return ranked[i].tier < ranked[j].tier
		}
		return ranked[i].index < ranked[j].index
	})
	traced := make([]TraceArtifact, 0, MaxTraceNoteTests)
	seenWhere := make(map[string]bool)
	for _, r := range ranked {
		where := fmt.Sprintf("#%d", r.index)
		if r.item.Spec != "" {
			where = failureWhereOf(r.item, failures)
		}
		if seenWhere[where] {
			continue
		}
		seenWhere[where] = true
		traced = append(traced, r.item)
		if len(traced) == MaxTraceNoteTests {
			break
		}
	}

	wrapped := false
	anyFailed := false
	var failedReqs []TraceRequest
	for _, item := range traced {
		for _, req := range item.Requests {
			if req.Sent != "" && wrappedInData(req.Sent) {
				wrapped = true
			}
			if FailedRequest(req) {
				anyFailed = true
				failedReqs = append(failedReqs, req)
			}
		}
	}
	hiddenBox := HiddenBoxNote(traced)
	everyCountMismatch := CountMismatchNote(traced)
	missingPrefix := missingAPIPrefixRequests(traced, apiPrefixes)
	missingKeys := make(map[string]bool, len(missingPrefix))
	for _, req := range missingPrefix {
		missingKeys[req.method+" "+req.path] = true
	}
	everyFailureLacksPrefix := len(failedReqs) > 0
	for _, req := range failedReqs {
		p := sameOriginPath(req)
		if p == "" || !missingKeys[req.Method+" "+p] {
			everyFailureLacksPrefix = false
			break
		}
	}
	prefixAdvice := ""
	if len(missingPrefix) > 0 {
		lim := len(missingPrefix)
		if lim > 2 {
			lim = 2
		}
		parts := make([]string, lim)
		for i := 0; i < lim; i++ {
			parts[i] = missingAPIPrefixSentence(missingPrefix[i])
		}
		prefixAdvice = " " + strings.Join(parts, " ")
	}
	var authRefusals []TraceRequest
	onlyLogoutFailures := len(failedReqs) > 0
	for _, req := range failedReqs {
		if !isLogoutRequest(req) {
			onlyLogoutFailures = false
			if sameOriginPath(req) != "" && (req.Status == 401 || req.Status == 403) {
				authRefusals = append(authRefusals, req)
			}
		}
	}
	everyFailureAuth := len(failedReqs) > 0 && len(authRefusals) == len(failedReqs)
	authAdvice := authRefusalAdvice(traced, rep.AuthEndpoints, failures)

	foreignOrigins := foreignOriginAPIRequests(traced, apiPrefixes)
	setupOriginLead := ""
	if len(foreignOrigins) > 0 {
		setupOriginLead = foreignOriginSentence(foreignOrigins[0], target)
	}

	stalls := make([]*stalledNav, len(traced))
	everyTracedStalls := true
	anyStalled := false
	stalledWaitsSeen := make(map[string]bool)
	var stalledWaits []string
	for i, item := range traced {
		stalls[i] = stalledNavigation(item, rep)
		if stalls[i] == nil {
			everyTracedStalls = false
		} else {
			anyStalled = true
			if !stalledWaitsSeen[stalls[i].reported] {
				stalledWaitsSeen[stalls[i].reported] = true
				stalledWaits = append(stalledWaits, stalls[i].reported)
			}
		}
	}
	var stalledAssets []string
	if everyTracedStalls {
		seenAssets := make(map[string]bool)
		for _, s := range stalls {
			for _, a := range s.assets {
				lbl := traceRequestLabel(a.Method, a.Path)
				if !seenAssets[lbl] {
					seenAssets[lbl] = true
					stalledAssets = append(stalledAssets, lbl)
				}
			}
		}
	}

	silentAPIRequests := failedAPIRequests(traced, apiPrefixes)
	hasPendingRequests := false
	silentNavigations := 0
	for _, item := range traced {
		if navigationTimedOut(item, failures) {
			silentNavigations++
		}
		if !hasPendingRequests {
			for _, req := range item.Requests {
				if UnansweredRequest(req) {
					hasPendingRequests = true
					break
				}
			}
		}
		if !hasPendingRequests && item.LastAction != nil {
			for _, req := range item.LastAction.Requests {
				if UnansweredRequest(req) {
					hasPendingRequests = true
					break
				}
			}
		}
	}
	serverSilent := len(silentAPIRequests) >= 2 || silentNavigations > 0
	serverSilentLead := ""
	if len(silentAPIRequests) >= 2 {
		serverSilentLead = serverSilentReading(silentAPIRequests, silentNavigations, true) + "\n\n"
	}

	rows := make([]string, 0, len(traced))
	staleRouteRows := 0
	for index, item := range traced {
		lead := item.Lead
		step := item.LastAction
		stall := stalls[index]
		stalledNavFlag := stall != nil
		var stalled []TraceRequest
		if stall != nil {
			stalled = stall.assets
		}
		stalledKeys := make(map[string]bool, len(stalled))
		for _, r := range stalled {
			stalledKeys[traceRequestKey(r)] = true
		}
		var pendingAssets []TraceRequest
		pendingKeys := make(map[string]bool)
		for _, r := range item.Requests {
			k := traceRequestKey(r)
			if StalledDocumentSubresource(r) && !stalledKeys[k] {
				pendingAssets = append(pendingAssets, r)
				pendingKeys[k] = true
			}
		}
		var stepRequests []TraceRequest
		stepKeys := make(map[string]bool)
		if step != nil && !stalledNavFlag {
			for _, r := range step.Requests {
				k := traceRequestKey(r)
				if !pendingKeys[k] {
					stepRequests = append(stepRequests, r)
					stepKeys[k] = true
				}
			}
		}
		var requests []TraceRequest
		for _, r := range item.Requests {
			k := traceRequestKey(r)
			if IsStaticAssetRequest(r) || stepKeys[k] {
				continue
			}
			if lead != nil && traceRequestKey(*lead) == k {
				continue
			}
			requests = append(requests, r)
		}
		var failed, unanswered, answered []TraceRequest
		for _, r := range requests {
			if FailedRequest(r) {
				failed = append(failed, r)
			} else if UnansweredRequest(r) {
				unanswered = append(unanswered, r)
			} else {
				answered = append(answered, r)
			}
		}
		var budget *float64
		if stall != nil {
			budget = stall.budgetMS
		}
		room := MaxTraceNoteRequests
		var parts []string
		if item.CountMismatch != nil {
			parts = append(parts, CountMismatchSentence(*item.CountMismatch))
		}
		if step != nil && !stalledNavFlag {
			head := fmt.Sprintf("the test's last action was %s at %s", step.API, traceActionClock(item, step.Start))
			pageBefore := step.PageBefore
			pageAfter := step.PageAfter
			staleRoute := len(stepRequests) == 0 && pageBefore != "" && pageAfter != "" && pageBefore != pageAfter
			if staleRoute {
				staleRouteRows++
				parts = append(parts, fmt.Sprintf(
					"%s, and it sent no request — the page moved from %s to %s. The page changed route but fetched nothing new, so it is still showing the previous route's data: check how the page reads the route (a param the route does not define is always undefined; a missing effect dependency on the route means the fetch never re-runs), not the markup or the CSS",
					head, pageBefore, pageAfter,
				))
			} else if len(stepRequests) == 0 {
				parts = append(parts, head+", and it sent no request")
			} else {
				shown := collapseTraceRequests(stepRequests, item.Repeated)
				if len(shown) > room {
					shown = shown[:room]
				}
				room -= len(shown)
				rendered := make([]string, len(shown))
				for i, entry := range shown {
					rendered[i] = traceShownRequest(entry, TraceNoteLeadGotChars)
				}
				parts = append(parts, fmt.Sprintf("%s, and it sent %s", head, strings.Join(rendered, "; ")))
			}
			if !staleRoute && pageAfter != "" {
				if pageBefore != "" && pageBefore != pageAfter {
					parts = append(parts, fmt.Sprintf("the page then navigated to %s", pageAfter))
				} else {
					parts = append(parts, fmt.Sprintf("the page stayed at %s", pageAfter))
				}
			}
			if len(stepRequests) > 0 {
				stepLast := stepRequests[len(stepRequests)-1]
				if stepLast.Status >= 400 && stepLast.Status < 500 && isLogoutRequest(stepLast) &&
					step.PageBefore != "" && step.PageAfter != "" && step.PageBefore == step.PageAfter {
					parts = append(parts, logoutIgnoredSentence(stepLast, step.PageAfter))
				}
			}
		} else if lead != nil {
			collapsed := collapseTraceRequests([]TraceRequest{*lead}, item.Repeated)
			if len(collapsed) > 0 {
				parts = append(parts, "the failing step sent "+traceShownRequest(collapsed[0], TraceNoteLeadGotChars))
			} else {
				parts = append(parts, "the failing step sent "+traceRequestWithBody(*lead, TraceNoteLeadGotChars))
			}
			room--
		}
		if len(failed) > 0 {
			shown := collapseTraceRequests(failed, item.Repeated)
			if len(shown) > room {
				shown = shown[:room]
			}
			room -= len(shown)
			rendered := make([]string, len(shown))
			for i, entry := range shown {
				rendered[i] = traceShownRequest(entry, -1)
			}
			parts = append(parts, "failed: "+strings.Join(rendered, "; "))
		}
		if len(stalled) > 0 && room > 0 {
			shown := stalled
			if len(shown) > room {
				shown = shown[:room]
			}
			room -= len(shown)
			lbls := make([]string, len(shown))
			for i, r := range shown {
				lbls[i] = traceRequestLabel(r.Method, r.Path)
			}
			navName := "navigation"
			if stall != nil && stall.reported != "" {
				navName = stall.reported
			}
			budgetTail := ""
			if budget != nil {
				budgetTail = fmt.Sprintf(" of the suite's %d s per-test budget", int(math.Round(*budget/1000)))
			}
			parts = append(parts, fmt.Sprintf(
				"never finished: %s — a document subresource with no response, still in flight when the %s wait ran out%s",
				strings.Join(lbls, "; "), navName, budgetTail,
			))
		}
		if len(pendingAssets) > 0 && room > 0 {
			shown := pendingAssets
			if len(shown) > room {
				shown = shown[:room]
			}
			room -= len(shown)
			lbls := make([]string, len(shown))
			for i, r := range shown {
				lbls[i] = traceRequestLabel(r.Method, r.Path)
			}
			parts = append(parts, "had no recorded response when the test ended; that alone does not establish the cause: "+strings.Join(lbls, "; "))
		}
		if len(unanswered) > 0 && room > 0 {
			shown := unanswered
			if len(shown) > room {
				shown = shown[:room]
			}
			room -= len(shown)
			lbls := make([]string, len(shown))
			for i, r := range shown {
				lbls[i] = traceRequestLabel(r.Method, r.Path)
			}
			parts = append(parts, "no response recorded — possibly still in flight when the test ended or cancelled; that alone does not establish the cause: "+strings.Join(lbls, "; "))
		}
		if len(answered) > 0 && room > 0 {
			label := "answered"
			if step != nil && !stalledNavFlag && len(stepRequests) == 0 {
				label = "also answered (started before the action)"
			}
			shown := collapseTraceRequests(answered, item.Repeated)
			if len(shown) > room {
				shown = shown[:room]
			}
			rendered := make([]string, len(shown))
			for i, entry := range shown {
				rendered[i] = traceShownRequest(entry, -1)
			}
			parts = append(parts, label+": "+strings.Join(rendered, "; "))
		}
		if len(item.Console) > 0 {
			lim := len(item.Console)
			if lim > 2 {
				lim = 2
			}
			lines := make([]string, lim)
			for i := 0; i < lim; i++ {
				cut, _ := runeSliceMax(traceConsoleLine(item.Console[i]), 160)
				lines[i] = cut
			}
			parts = append(parts, "console: "+strings.Join(lines, " | "))
		}
		var others []TraceContextEvidence
		for _, c := range item.OtherContexts {
			if len(c.Requests) > 0 {
				others = append(others, c)
			}
		}
		otherLim := len(others)
		if otherLim > 2 {
			otherLim = 2
		}
		for oi := 0; oi < otherLim; oi++ {
			ctx := others[oi]
			label := "another browser context the test opened"
			if oi == 0 {
				label = "a second browser context, opened by the test for set-up and not the page the assertion ran on"
			}
			rLim := len(ctx.Requests)
			if rLim > 2 {
				rLim = 2
			}
			rLines := make([]string, rLim)
			for ri := 0; ri < rLim; ri++ {
				rLines[ri] = traceRequestLine(ctx.Requests[ri])
			}
			parts = append(parts, label+": "+strings.Join(rLines, "; "))
		}
		if len(parts) == 0 && item.HiddenBox != nil {
			parts = append(parts, "the failing assertion resolved its locator and Playwright calls the element hidden")
		}
		rows = append(rows, fmt.Sprintf("  %d. %s — %s", index+1, failureWhereOf(item, failures), strings.Join(parts, " — ")))
	}

	distinct := make(map[string]bool)
	for i, item := range candidates {
		w := fmt.Sprintf("#%d", i)
		if item.Spec != "" {
			w = failureWhereOf(item, failures)
		}
		distinct[w] = true
	}
	more := ""
	if len(distinct) > len(traced) {
		more = fmt.Sprintf("\n  … and %d more traced failures", len(distinct)-len(traced))
	}

	allUnattributed := true
	for _, item := range traced {
		if !item.Unattributed {
			allUnattributed = false
			break
		}
	}

	allNavNeverFinished := len(candidates) > 0
	for _, item := range candidates {
		if !navigationNeverFinished(item) {
			allNavNeverFinished = false
			break
		}
	}
	var transport *traceTransportFailure
	if allNavNeverFinished {
		transport = traceTransportFailureOf(candidates)
	}
	transportLead := ""
	if transport != nil {
		gzipHint := ""
		if transport.err == "net::ERR_CONTENT_DECODING_FAILED" {
			gzipHint = "A body whose gzip `content-encoding` no longer matches its bytes does this; a `vite preview` over a build must be started with `MOL_E2E_PREVIEW_PLUGIN=0 npx vite preview --host 127.0.0.1 --port 4173 --strictPort`. "
		}
		transportLead = fmt.Sprintf(
			"Every failure this run traced is the same browser TRANSPORT failure: `page.goto` timed out because the document at %s ended `%s` — the page never loaded, so none of these failures is the app's code or a selector. %sFix the server before the app.\n\n",
			transport.where, transport.err, gzipHint,
		)
	}

	stalledLead := ""
	if transport == nil && len(stalledAssets) > 0 {
		noun := "subresources"
		pronoun := "them"
		if len(stalledAssets) == 1 {
			noun = "subresource"
			pronoun = "it"
		}
		nextStep := fmt.Sprintf(
			"re-run the same tests once, unchanged, against %s before editing anything, and if the stall repeats measure that exact fetch (`curl -o /dev/null -w '%%{time_starttransfer} %%{time_total}' <url>`) before treating it as the app's.\n\n",
			target,
		)
		if rep.ProductionBuildAdvised {
			nextStep = "the run's own test note already names the next measurement — the same suite against a production build, because the dev server's page load is not the built app's — take that one step first, and come back to the app only if the same navigation times out there too with a stalled asset in the trace.\n\n"
		}
		stalledLead = fmt.Sprintf(
			"Every failure this run traced is a navigation the runner reported failing (%s), and the document's own %s %s never got a response — the navigation was waiting on %s when the test's budget ran out. That is the host or the network serving the asset, not the app's state or a selector: %s",
			strings.Join(stalledWaits, ", "), noun, strings.Join(stalledAssets, ", "), pronoun, nextStep,
		)
	}

	everyStaleRoute := staleRouteRows > 0 && staleRouteRows == len(traced) && !anyFailed && !anyStalled && !allUnattributed && transport == nil
	staleRouteLead := ""
	if everyStaleRoute {
		staleRouteLead = "Every failure this run traced is the same shape: the failing action asked the API for nothing and the page changed route, so the page is still showing the data it fetched for the route before. Read how each page derives its query from the route — a param the route does not define is always undefined, and a missing effect dependency on the route means the fetch never re-runs — before touching the markup or the CSS.\n\n"
	}

	var missingOrder []string
	missingByResp := make(map[string]TraceMissingText)
	for _, item := range traced {
		if item.MissingText == nil {
			continue
		}
		m := *item.MissingText
		key := m.Method + " " + m.Path + "\x00" + m.Text
		prev, ok := missingByResp[key]
		if !ok {
			missingOrder = append(missingOrder, key)
			missingByResp[key] = m
		} else if !prev.Dropped && m.Dropped {
			missingByResp[key] = m
		}
	}
	missingTextLead := ""
	if len(missingOrder) > 0 {
		lim := len(missingOrder)
		if lim > 2 {
			lim = 2
		}
		parts := make([]string, lim)
		for i := 0; i < lim; i++ {
			parts[i] = missingTextSentence(missingByResp[missingOrder[i]])
		}
		missingTextLead = strings.Join(parts, " ") + "\n\n"
	}

	var rcOrder []string
	rcMap := make(map[string]TraceReadContradiction)
	for _, item := range traced {
		if item.ReadContradiction == nil {
			continue
		}
		rc := *item.ReadContradiction
		key := rc.Field + "\x00" + rc.Write.Method + " " + rc.Write.Path
		if _, ok := rcMap[key]; !ok {
			rcOrder = append(rcOrder, key)
			rcMap[key] = rc
		}
	}
	readContradictionLead := ""
	if len(rcOrder) > 0 {
		lim := len(rcOrder)
		if lim > 2 {
			lim = 2
		}
		parts := make([]string, lim)
		for i := 0; i < lim; i++ {
			parts[i] = readContradictionSentence(rcMap[rcOrder[i]])
		}
		readContradictionLead = strings.Join(parts, " ") + "\n\n"
	}

	var frOrder []string
	frMap := make(map[string]formResetEvidence)
	for _, item := range traced {
		fr := formResetOf(item)
		if fr == nil {
			continue
		}
		key := fr.request.Method + " " + fr.request.Path + "\x00" + fr.field
		if _, ok := frMap[key]; !ok {
			frOrder = append(frOrder, key)
			frMap[key] = *fr
		}
	}
	formResetLead := ""
	if len(frOrder) > 0 {
		lim := len(frOrder)
		if lim > 2 {
			lim = 2
		}
		parts := make([]string, lim)
		for i := 0; i < lim; i++ {
			parts[i] = formResetSentence(frMap[frOrder[i]])
		}
		formResetLead = strings.Join(parts, " ") + "\n\n"
	}

	var loopGroup *TraceRequestRepeat
	for _, item := range traced {
		for i := range item.Repeated {
			g := &item.Repeated[i]
			if g.Count >= TraceNoteLoopRepeats {
				if loopGroup == nil || g.Count > loopGroup.Count {
					loopGroup = g
				}
			}
		}
	}
	loopLead := ""
	if loopGroup != nil {
		loopLead = requestLoopSentence(*loopGroup, traceCallSiteOf(*loopGroup, rep.CallSites)) + "\n\n"
	}

	var header string
	if allUnattributed {
		header = fmt.Sprintf(
			"The platform read the failing tests' own Playwright traces from the run against %s (what each page sent and got — the requests their contexts recorded, with no claim about which action caused them, then the ones that failed, the ones that got no response, and the last answered ones):\n",
			target,
		)
	} else {
		header = fmt.Sprintf(
			"The platform read the failing tests' own Playwright traces from the run against %s (what each page sent and got — first what the test's last action sent and where the page went next, then the requests that failed, the ones that got no response, and its last answered ones):\n",
			target,
		)
	}

	var closing string
	if anyFailed {
		if everyFailureLacksPrefix || onlyLogoutFailures {
			closing = ""
		} else if everyFailureAuth {
			closing = authAdvice
		} else {
			closing = "A click that changed nothing is usually one of these requests failing, not the selector: read the handler this route reaches in your own source, and stop `catch`-ing the request of a user action silently — log it." + authAdvice
		}
	} else if anyStalled {
		if rep.ProductionBuildAdvised {
			closing = "No listed request failed — none got a 4xx/5xx or a network error — but a navigation the runner reported failing was still waiting on a document subresource that never answered. Do not read this as a page-state bug, and do not re-run the same tests unchanged: the run’s own test note names the production build as the next measurement — take that one step first, and change the app only if the same navigation times out there with no stalled asset in the trace."
		} else {
			closing = "No listed request failed — none got a 4xx/5xx or a network error — but the document did not finish loading because its own subresource never answered. Do not read this as a page-state bug: re-run these tests against the same URL first, and change the app only if the same navigation times out again with no stalled asset in the trace."
		}
	} else if allUnattributed {
		closing = "No listed request failed — none got a 4xx/5xx or a network error. The trace held more than one browser context and nothing ties a page to the failing assertion, so no action or URL is attributed here: read the requests above together with the runner’s own failure text to tell which page the test asserted on, and read that page’s state, not the selector."
	} else if everyStaleRoute {
		closing = "No listed request failed — none got a 4xx/5xx or a network error — and the failing action sent no request at all, so there is no response to read. The page changed route and fetched nothing, which is why it still shows the previous route’s data: fix how the page reads the route, not the selector."
	} else if hiddenBox != "" {
		closing = hiddenBox
	} else if serverSilent {
		closing = fmt.Sprintf(
			"No listed request failed — none got a 4xx/5xx or a network error — but %s Re-run only these tests against %s (`--last-failed`) or inspect the app's runtime log for the same window to distinguish the cause.",
			serverSilentReading(silentAPIRequests, silentNavigations, false), target,
		)
	} else if everyCountMismatch != "" {
		closing = everyCountMismatch
	} else if hasPendingRequests {
		closing = "No listed request failed with a 4xx/5xx or a network error, but some requests have no recorded response. This does not establish whether the server stalled or the browser cancelled the request. Read the pending paths alongside the failed action and its timeout."
	} else {
		closing = "No listed request failed with a 4xx/5xx or a network error. That does not establish that its response body or the page state was correct. Read what the test's last action sent (the first line of each row) and what the page did next: a request that answered (2xx included) while the page still did not show the state the assertion waited on is the fact to read — its status and response body, not the selector. If the request is not the one the test meant — an unfollow sent where the test clicked follow — the state the action read was stale before it."
	}

	wrappedNote := ""
	if wrapped {
		wrappedNote = " The API received a body wrapped in `data`: app-http’s `post(url, data, config)` / `put(url, data, config)` / `patch(url, data, config)` take the body as their SECOND argument — `post('/users', { user })`, not `post('/users', { data: { user } })`."
	}

	return serverSilentLead +
		loopLead +
		readContradictionLead +
		formResetLead +
		missingTextLead +
		transportLead +
		setupOriginLead +
		stalledLead +
		staleRouteLead +
		header +
		strings.Join(rows, "\n") + more + "\n" +
		closing +
		prefixAdvice +
		wrappedNote
}

func isWordOrHyphenByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_' || b == '-'
}

func traceSettings(text string) []string {
	codeRunes := []rune(CodeWithModuleSpecifiers(text))
	matches := reTraceSettingRaw.FindAllStringSubmatchIndex(text, -1)
	var modes []string
	for _, m := range matches {
		matchStart, matchEnd := m[0], m[1]
		if matchEnd < len(text) && isWordOrHyphenByte(text[matchEnd]) {
			continue
		}
		runeIdx := utf8.RuneCountInString(text[:matchStart])
		if runeIdx+len("trace:") > len(codeRunes) || string(codeRunes[runeIdx:runeIdx+len("trace:")]) != "trace:" {
			continue
		}
		modes = append(modes, text[m[2]:m[3]])
	}
	return modes
}

// SuiteRecordsTraces reports whether a Playwright config records traces for failing tests regardless of retries.
func SuiteRecordsTraces(configText string) bool {
	settings := traceSettings(configText)
	if len(settings) == 0 {
		return false
	}
	for _, mode := range settings {
		if !recordingTraceModes[mode] {
			return false
		}
	}
	return true
}

func suiteTracesOnRetry(configText string) string {
	for _, mode := range traceSettings(configText) {
		if retryTraceModes[mode] {
			return mode
		}
	}
	return ""
}

func unquoteShellArg(word string) string {
	if len(word) >= 2 && (word[0] == '\'' || word[0] == '"') && word[len(word)-1] == word[0] {
		return word[1 : len(word)-1]
	}
	return word
}

func playwrightOption(command, name string) (string, bool) {
	var args []string
	for _, located := range LocatedCommandSegments(command) {
		if located.Segment != nil && located.Segment.Program == "playwright" && len(located.Segment.Args) > 0 && located.Segment.Args[0] == "test" {
			args = located.Segment.Args
			break
		}
	}
	value := ""
	found := false
	for i := 1; i < len(args); i++ {
		word := unquoteShellArg(args[i])
		if word == "--" {
			break
		}
		if word == name {
			i++
			if i < len(args) {
				value = unquoteShellArg(args[i])
			} else {
				value = ""
			}
			found = true
		} else if strings.HasPrefix(word, name+"=") {
			value = unquoteShellArg(word[len(name)+1:])
			found = true
		} else if rePWValueFlag.MatchString(word) {
			i++
		}
	}
	return value, found
}

// NamesNoRetries reports whether the command pins `--retries=0` (either spelling).
func NamesNoRetries(command string) bool {
	val, ok := playwrightOption(LogicalCommandText(command), "--retries")
	return ok && val == "0"
}

func namesTraceMode(command string) bool {
	_, ok := playwrightOption(command, "--trace")
	return ok
}

func playwrightOptionOffset(command string) (int, bool) {
	for _, located := range LocatedCommandSegments(command) {
		if located.Segment == nil || located.ProgramOffset == nil || located.Start == nil || located.End == nil {
			continue
		}
		if !rePWTestSegment.MatchString(located.Segment.Text) {
			continue
		}
		return StatementArgumentEnd(command, *located.Start, *located.End)
	}
	return 0, false
}

func startsWithTypeKeyword(clause string) bool {
	trimmed := strings.TrimSpace(clause)
	if !strings.HasPrefix(trimmed, "type") {
		return false
	}
	if len(trimmed) == 4 {
		return true
	}
	b := trimmed[4]
	return !((b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_' || b == '$')
}

func relativeImports(text string) []string {
	code := CodeWithModuleSpecifiers(text)
	var out []string
	seen := make(map[string]bool)
	add := func(spec string) {
		if spec != "" && !seen[spec] {
			seen[spec] = true
			out = append(out, spec)
		}
	}
	for _, m := range reImportExportFrom.FindAllStringSubmatch(code, -1) {
		if m[3] != m[5] || startsWithTypeKeyword(m[2]) {
			continue
		}
		if strings.HasPrefix(m[4], "./") || strings.HasPrefix(m[4], "../") {
			add(m[4])
		}
	}
	for _, m := range reRequireImportCall.FindAllStringSubmatch(code, -1) {
		if m[1] != m[3] {
			continue
		}
		add(m[2])
	}
	for _, m := range reBareRelativeImport.FindAllStringSubmatch(code, -1) {
		if m[1] != m[3] {
			continue
		}
		add(m[2])
	}
	return out
}

func usesImportedSettings(text, specifier string) bool {
	code := CodeWithModuleSpecifiers(text)
	var bindings []string
	for _, m := range reImportExportFrom.FindAllStringSubmatch(code, -1) {
		if m[3] != m[5] || startsWithTypeKeyword(m[2]) || m[4] != specifier {
			continue
		}
		if m[1] == "export" {
			return true
		}
		bindings = append(bindings, reIdentTokens.FindAllString(m[2], -1)...)
	}
	for _, m := range reVarRequireImport.FindAllStringSubmatch(code, -1) {
		if m[2] != m[4] || m[3] != specifier {
			continue
		}
		bindings = append(bindings, m[1])
	}
	for _, name := range bindings {
		pat := regexp.MustCompile(`(?:\.\.\.\s*|export\s+default\s+(?:defineConfig\s*\(\s*)?|module\.exports\s*=\s*)` + regexp.QuoteMeta(name) + `\b`)
		if pat.MatchString(code) {
			return true
		}
	}
	return false
}

func traceModuleNames(target string) []string {
	replacements := map[string][]string{
		".js":  {".jsx", ".ts", ".tsx"},
		".jsx": {".tsx"},
		".cjs": {".cts"},
		".mjs": {".mts"},
		"":     {".js", ".ts", ".jsx", ".tsx", ".cjs", ".mjs", ".cts", ".mts"},
	}
	ext := reModuleExt.FindString(target)
	stem := target
	if ext != "" {
		stem = target[:len(target)-len(ext)]
	}
	out := []string{target}
	for _, suffix := range replacements[ext] {
		out = append(out, stem+suffix)
	}
	return out
}

func traceDirectoryOf(p string) string {
	at := strings.LastIndex(p, "/")
	if at <= 0 {
		return "/"
	}
	return p[:at]
}

func traceNormalizedPath(p string) string {
	var out []string
	for _, part := range strings.Split(p, "/") {
		if part == "" || part == "." {
			continue
		}
		if part == ".." {
			if len(out) > 0 {
				out = out[:len(out)-1]
			}
		} else {
			out = append(out, part)
		}
	}
	return "/" + strings.Join(out, "/")
}

func traceUnder(base, p string) string {
	if strings.HasPrefix(p, "/") {
		return traceNormalizedPath(p)
	}
	return traceNormalizedPath(base + "/" + p)
}

type traceConfigFile struct {
	path string
	text string
}

func readRunConfig(
	ctx context.Context,
	command string,
	cwd string,
	readFile func(ctx context.Context, path string) (string, error),
	readDir func(ctx context.Context, path string) ([]BackendDirEntry, error),
) string {
	if readFile == nil {
		return ""
	}
	base := SuiteRunDirectory(command, cwd)
	if base == "" {
		return ""
	}
	var args []string
	for _, located := range LocatedCommandSegments(command) {
		if located.Segment != nil && located.Segment.Program == "playwright" && len(located.Segment.Args) > 0 && located.Segment.Args[0] == "test" {
			args = located.Segment.Args
			break
		}
	}
	explicit := ""
	for i := 1; i < len(args); i++ {
		arg := unquoteShellArg(args[i])
		if arg == "--" {
			break
		}
		if arg == "--config" || arg == "-c" {
			i++
			if i < len(args) {
				explicit = unquoteShellArg(args[i])
			} else {
				explicit = ""
			}
		} else if strings.HasPrefix(arg, "--config=") {
			explicit = unquoteShellArg(arg[len("--config="):])
		} else if strings.HasPrefix(arg, "-c") && len(arg) > 2 {
			explicit = unquoteShellArg(arg[2:])
		}
	}

	directories := make(map[string][]BackendDirEntry)
	dirQueried := make(map[string]bool)
	list := func(p string) ([]BackendDirEntry, bool) {
		if !dirQueried[p] {
			if len(dirQueried) >= 6 {
				return nil, false
			}
			dirQueried[p] = true
			if readDir != nil {
				entries, err := readDir(ctx, p)
				if err == nil {
					directories[p] = entries
					return entries, true
				}
			}
			return nil, false
		}
		entries, ok := directories[p]
		return entries, ok
	}

	seen := make(map[string]bool)
	configReads := 0
	importReads := 0
	read := func(p string, imported bool) *traceConfigFile {
		p = traceNormalizedPath(p)
		if seen[p] {
			return nil
		}
		if imported && importReads >= traceImportReadBudget {
			return nil
		}
		if !imported && configReads >= traceConfigReadBudget {
			return nil
		}
		seen[p] = true
		if imported {
			importReads++
		} else {
			configReads++
		}
		text, err := readFile(ctx, p)
		if err != nil || text == "" {
			return nil
		}
		return &traceConfigFile{path: p, text: text}
	}

	existing := func(names []string) []string {
		if len(names) == 0 {
			return nil
		}
		entries, ok := list(traceDirectoryOf(names[0]))
		if !ok {
			return names
		}
		var out []string
		for _, name := range names {
			baseName := name[strings.LastIndex(name, "/")+1:]
			for _, entry := range entries {
				if entry.Type == "file" && entry.Name == baseName {
					out = append(out, name)
					break
				}
			}
		}
		return out
	}

	configPath := base
	if explicit != "" {
		configPath = traceUnder(base, explicit)
	}
	isConfigDir := explicit == "" || configPath == "/"
	if !isConfigDir {
		if entries, ok := list(traceDirectoryOf(configPath)); ok {
			baseName := configPath[strings.LastIndex(configPath, "/")+1:]
			for _, entry := range entries {
				if entry.Type == "directory" && entry.Name == baseName {
					isConfigDir = true
					break
				}
			}
		}
	}
	var candidates []string
	if isConfigDir {
		for _, name := range playwrightConfigNames {
			candidates = append(candidates, traceUnder(configPath, name))
		}
		candidates = existing(candidates)
	} else {
		candidates = []string{configPath}
	}

	var found *traceConfigFile
	for _, candidate := range candidates {
		found = read(candidate, false)
		if found != nil {
			break
		}
	}
	if found == nil {
		return ""
	}

	var resolve func(target string, depth int) *traceConfigFile
	resolve = func(target string, depth int) *traceConfigFile {
		for _, name := range existing(traceModuleNames(target)) {
			if file := read(name, true); file != nil {
				return file
			}
		}
		if readDir == nil || depth > 1 {
			return nil
		}
		entries, ok := list(target)
		if !ok {
			return nil
		}
		hasPkgJSON := false
		for _, entry := range entries {
			if entry.Name == "package.json" && entry.Type == "file" {
				hasPkgJSON = true
				break
			}
		}
		if hasPkgJSON {
			if metadata := read(traceUnder(target, "package.json"), true); metadata != nil {
				var pkg map[string]any
				if err := json.Unmarshal([]byte(metadata.text), &pkg); err != nil {
					return nil
				}
				if mainVal, ok := pkg["main"].(string); ok && mainVal != "" {
					joined := traceUnder(target, mainVal)
					if joined != target {
						if file := resolve(joined, depth+1); file != nil {
							return file
						}
					}
				}
			}
		}
		for _, name := range existing(traceModuleNames(traceUnder(target, "index"))) {
			if file := read(name, true); file != nil {
				return file
			}
		}
		return nil
	}

	imports := make(map[string][]*traceConfigFile)
	level := []*traceConfigFile{found}
	for depth := 0; depth < 2 && len(level) > 0; depth++ {
		var next []*traceConfigFile
		for _, file := range level {
			for _, spec := range relativeImports(file.text) {
				imported := resolve(traceUnder(traceDirectoryOf(file.path), spec), 0)
				if imported == nil {
					continue
				}
				if usesImportedSettings(file.text, spec) {
					imports[file.path] = append(imports[file.path], imported)
				}
				next = append(next, imported)
			}
		}
		level = next
	}

	var effective func(file *traceConfigFile) string
	effective = func(file *traceConfigFile) string {
		if len(traceSettings(file.text)) > 0 {
			return file.text
		}
		parts := []string{file.text}
		for _, child := range imports[file.path] {
			parts = append(parts, effective(child))
		}
		return strings.Join(parts, "\n")
	}
	return effective(found)
}

// DiagnosisTraceCommand adds `--trace=retain-on-failure` to a diagnosis Playwright run
// when its suite config would otherwise leave no trace behind.
func DiagnosisTraceCommand(ctx context.Context, args DiagnosisTraceArgs) DiagnosisTraceRewrite {
	unchanged := DiagnosisTraceRewrite{Command: args.Command}
	if namesTraceMode(args.Command) {
		return unchanged
	}
	if !IsPlaywrightRunCommand(args.Command) {
		return unchanged
	}
	target := PlaywrightCommandTarget(args.Command)
	if target != "local" && !NamesNoRetries(args.Command) {
		return unchanged
	}
	if target == "local" && !IsDiagnosisRun(args.Command, &DiagnosisRunContext{ApprovedExclusions: args.ApprovedExclusions}) {
		return unchanged
	}
	config := readRunConfig(ctx, args.Command, args.Cwd, args.ReadFile, args.ReadDir)
	if SuiteRecordsTraces(config) {
		return unchanged
	}
	retryTrace := suiteTracesOnRetry(config)
	at, ok := playwrightOptionOffset(args.Command)
	if !ok {
		return unchanged
	}
	reason := ""
	if retryTrace == "" {
		suffix := " (it sets none)"
		if reTraceKey.MatchString(config) {
			suffix = ""
		}
		reason = fmt.Sprintf("the suite's config records no trace for a failure%s", suffix)
	} else {
		reason = fmt.Sprintf("the suite records traces only on a retry (`%s`), and this run allows none", retryTrace)
	}
	return DiagnosisTraceRewrite{
		Command: args.Command[:at] + " " + DiagnosisTraceFlag + args.Command[at:],
		Change: fmt.Sprintf(
			"Added `%s`: %s, and a failing test's own network log is what the platform reads the cause from. It keeps a trace only for a test that fails; the recording still runs for every action of every test and slows each one, so measure a timing budget once with `--trace=off` before changing the app.",
			DiagnosisTraceFlag, reason,
		),
	}
}
