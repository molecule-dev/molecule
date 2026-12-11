// Package stackfingerprint groups equivalent V8 and SpiderMonkey errors.
package stackfingerprint

import (
	"cmp"
	"crypto/sha1"
	"encoding/hex"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Frame is one stack line, retaining locations for display and raw fallback.
type Frame struct {
	Function string `json:"function"`
	File     string `json:"file"`
	Line     *int   `json:"line,omitempty"`
	Column   *int   `json:"column,omitempty"`
	IsEval   bool   `json:"isEval"`
	IsNative bool   `json:"isNative"`
	Raw      string `json:"raw"`
}

// NormalizedFrame identifies a call independently of its build directory and line.
type NormalizedFrame struct {
	Function string `json:"function"`
	File     string `json:"file"`
}

// Input is the error payload recorded by the caller.
type Input struct {
	Message string `json:"message,omitempty"`
	Stack   string `json:"stack,omitempty"`
	Type    string `json:"type,omitempty"`
}

// Options controls grouping. The default uses five frames and includes the error type.
type Options struct {
	TopFrames       *int
	IncludeType     *bool
	IncludeMessage  bool
	PathNormalizers []func(string) string
}

// Group contains the first error in a fingerprint group and its count.
type Group struct {
	Fingerprint string `json:"fingerprint"`
	Count       int    `json:"count"`
	SampleError Input  `json:"sampleError"`
}

var (
	frameStart   = regexp.MustCompile(`^at\b`)
	v8Frame      = regexp.MustCompile(`^at\s+(?:(.+?)\s+\()?(.*?)\)?$`)
	mozFrame     = regexp.MustCompile(`^(.*?)@(.+?)$`)
	trailing     = regexp.MustCompile(`^(.*?):(\d+)(?::(\d+))?$`)
	v8Eval       = regexp.MustCompile(`\beval at\b`)
	v8EvalTarget = regexp.MustCompile(`eval at .+?, (.+)$`)
	mozEval      = regexp.MustCompile(`>\s*(?:eval|Function)(?:\s+|:)(.+)$`)
	alias        = regexp.MustCompile(`\s+\[as\s+[^\]]+\]\s*$`)
)

// Parse reads mixed JavaScript stack formats without requiring an error header.
func Parse(stack string) []Frame {
	result := make([]Frame, 0)
	first := true
	for line := range strings.SplitSeq(stack, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if first {
			first = false
			if !frameStart.MatchString(line) && !strings.Contains(line, "@") {
				continue
			}
		}
		result = append(result, parseLine(line))
	}
	return result
}

func parseLine(raw string) Frame {
	if raw == "at <anonymous>" {
		return Frame{Function: "<anonymous>", Raw: raw}
	}
	if strings.HasPrefix(raw, "at ") {
		if parts := v8Frame.FindStringSubmatch(raw); parts != nil {
			fn := strings.TrimSpace(parts[1])
			location := strings.TrimPrefix(strings.TrimSpace(parts[2]), "(")
			isEval := fn == "eval" || v8Eval.MatchString(location)
			if match := v8EvalTarget.FindStringSubmatch(location); isEval && match != nil {
				location = match[1]
			}
			fn = alias.ReplaceAllString(fn, "")
			if location == "" && strings.Contains(fn, ":") {
				location, fn = fn, "<anonymous>"
			}
			if fn == "" || strings.HasSuffix(fn, ".<anonymous>") {
				fn = "<anonymous>"
			}
			return locationFrame(raw, fn, location, isEval, strings.Contains(raw, "(native)"))
		}
	}
	if parts := mozFrame.FindStringSubmatch(raw); parts != nil {
		fn, location := strings.TrimSpace(parts[1]), strings.TrimSpace(parts[2])
		if fn == "" {
			fn = "<anonymous>"
		}
		match := mozEval.FindStringSubmatch(location)
		if match != nil {
			location = match[1]
		}
		return locationFrame(raw, fn, location, match != nil, false)
	}
	return Frame{Function: "<unknown>", File: raw, Raw: raw}
}

func locationFrame(raw, fn, location string, eval bool, native bool) Frame {
	location = strings.TrimSpace(location)
	result := Frame{Function: fn, File: location, IsEval: eval, Raw: raw}
	if match := trailing.FindStringSubmatch(location); match != nil {
		result.File = match[1]
		result.Line, result.Column = number(match[2]), number(match[3])
	}
	result.IsNative = native || strings.HasPrefix(result.File, "node:") || result.File == "native"
	return result
}

func number(raw string) *int {
	value, err := strconv.Atoi(raw)
	if err != nil {
		return nil
	}
	return &value
}

var (
	drive         = regexp.MustCompile(`^[A-Za-z]:/`)
	tempDirectory = regexp.MustCompile(`^/(?:private/)?var/folders/[^/]+/[^/]+/T/`)
	dotHash       = regexp.MustCompile(`(?i)\.[a-f0-9]{6,32}(\.[a-z]+)$`)
	dashHash      = regexp.MustCompile(`(?i)-[a-f0-9]{6,32}(\.[a-z]+)$`)
	version       = regexp.MustCompile(`(?i)(@[a-z0-9-]+/[a-z0-9-]+|[a-z0-9-]+)@[\w.+-]+/`)
)

// NormalizeFrame applies built-in path rules and app-specific normalizers.
func NormalizeFrame(frame Frame, options Options) NormalizedFrame {
	if frame.IsEval {
		return NormalizedFrame{Function: "<eval>", File: "<eval>"}
	}
	file := frame.File
	fn := frame.Function
	if fn == "<unknown>" {
		file = frame.Raw
	} else {
		fn = alias.ReplaceAllString(strings.TrimSpace(fn), "")
		for _, prefix := range []string{"Object.", "Module."} {
			value, found := strings.CutPrefix(fn, prefix)
			first, _ := utf8.DecodeRuneInString(value)
			if found && value != "" && !unicode.IsSpace(first) && first != '\uFEFF' {
				fn = value
				break
			}
		}
		if fn == "" {
			fn = "<anonymous>"
		}
	}
	file = strings.ReplaceAll(strings.TrimPrefix(file, "file://"), "\\", "/")
	file = tempDirectory.ReplaceAllString(drive.ReplaceAllString(file, "/"), "/tmp/")
	if index := strings.LastIndex(file, "/node_modules/"); index >= 0 {
		file = file[index+1:]
	} else {
		for _, marker := range []string{"/src/", "/dist/", "/lib/", "/build/", "/app/"} {
			if index := strings.LastIndex(file, marker); index >= 0 {
				file = file[index+1:]
				break
			}
		}
	}
	file = dashHash.ReplaceAllString(dotHash.ReplaceAllString(file, "$1"), "$1")
	file, _, _ = strings.Cut(file, "?")
	file = version.ReplaceAllString(file, "$1/")
	for _, normalize := range options.PathNormalizers {
		if normalize != nil {
			file = normalize(file)
		}
	}
	return NormalizedFrame{Function: fn, File: file}
}

// Fingerprint returns the existing lowercase SHA-1 grouping key.
func Fingerprint(input Input, options Options) string {
	parts := make([]string, 0, 7)
	if (options.IncludeType == nil || *options.IncludeType) && input.Type != "" {
		parts = append(parts, "type:"+input.Type)
	}
	if options.IncludeMessage && input.Message != "" {
		parts = append(parts, "message:"+input.Message)
	}
	frames := Parse(input.Stack)
	count := 5
	if options.TopFrames != nil {
		count = *options.TopFrames
		if count < 0 {
			count = max(0, len(frames)+count)
		}
	}
	frames = frames[:min(len(frames), count)]
	if len(frames) == 0 {
		parts = append(parts, "bare:"+input.Type+":"+input.Message)
	}
	for _, frame := range frames {
		value := NormalizeFrame(frame, options)
		parts = append(parts, "frame:"+value.Function+"|"+value.File)
	}
	sum := sha1.Sum([]byte(strings.Join(parts, "\n")))
	return hex.EncodeToString(sum[:])
}

// GroupErrors returns descending frequencies. Equal counts retain input order.
func GroupErrors(inputs []Input, options Options) []Group {
	indices := make(map[string]int)
	groups := make([]Group, 0)
	for _, input := range inputs {
		key := Fingerprint(input, options)
		if index, exists := indices[key]; exists {
			groups[index].Count++
			continue
		}
		indices[key] = len(groups)
		groups = append(groups, Group{Fingerprint: key, Count: 1, SampleError: input})
	}
	slices.SortStableFunc(groups, func(a, b Group) int { return cmp.Compare(b.Count, a.Count) })
	return groups
}
