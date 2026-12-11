package aitools

import (
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

// RunFailureKind names the layer observed by a runner.
type RunFailureKind string

const (
	RunFailureConnection RunFailureKind = "connection"
	RunFailureStatus     RunFailureKind = "status"
	RunFailureAssertion  RunFailureKind = "assertion"
)

// ConnectionFailureKind classifies a request that never received a response.
type ConnectionFailureKind string

const (
	ConnectionTimeout ConnectionFailureKind = "timeout"
	ConnectionRefused ConnectionFailureKind = "refused"
	ConnectionReset   ConnectionFailureKind = "reset"
	ConnectionDNS     ConnectionFailureKind = "dns"
	ConnectionTLS     ConnectionFailureKind = "tls"
	ConnectionEmpty   ConnectionFailureKind = "empty"
)

// RunFailureClass retains the evidence needed to distinguish transport errors
// from a response that failed its test.
type RunFailureClass struct {
	Kind       RunFailureKind        `json:"kind"`
	Connection ConnectionFailureKind `json:"connection,omitempty"`
	Seconds    *int                  `json:"seconds,omitempty"`
	At         string                `json:"at,omitempty"`
}

var connectionFailures = []struct {
	kind    ConnectionFailureKind
	pattern *regexp.Regexp
}{
	{ConnectionEmpty, regexp.MustCompile(`\(\s*52\)\s*Empty reply from server`)},
	{ConnectionTimeout, regexp.MustCompile(`\(\s*28\)\s*Operation timed out|Operation timed out after \d+`)},
	{ConnectionDNS, regexp.MustCompile(`Could not resolve host`)},
	{ConnectionTLS, regexp.MustCompile(`(?i)\(\s*(?:35|51|58|59|60|77|83|90|91)\)\s|SSL connect error|SSL certificate problem|self[- ]signed certificate|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED`)},
	{ConnectionRefused, regexp.MustCompile(`\(\s*7\)\s*(?:Failed to connect|Couldn't connect)|Failed to connect to\s|Couldn't connect to server`)},
	{ConnectionReset, regexp.MustCompile(`\(\s*5[56]\)\s*(?:Recv|Send) failure|Connection reset by peer|socket hang up`)},
	{ConnectionTimeout, regexp.MustCompile(`net::ERR_(?:CONNECTION_)?TIMED_OUT|\bETIMEDOUT\b`)},
	{ConnectionDNS, regexp.MustCompile(`net::ERR_NAME_(?:NOT_RESOLVED|RESOLUTION_FAILED)|\bENOTFOUND\b|\bEAI_AGAIN\b`)},
	{ConnectionRefused, regexp.MustCompile(`net::ERR_CONNECTION_REFUSED|\bECONNREFUSED\b`)},
	{ConnectionEmpty, regexp.MustCompile(`net::ERR_EMPTY_RESPONSE`)},
	{ConnectionReset, regexp.MustCompile(`net::ERR_CONNECTION_(?:RESET|CLOSED|ABORTED)|\bECONNRESET\b`)},
	{ConnectionTLS, regexp.MustCompile(`(?i)net::ERR_(?:CERT|SSL|BAD_SSL)\w*`)},
}

var (
	statusFailure    = regexp.MustCompile(`(?m)^\s*error:\s*Assert status code\b|actual value is <\d{3}>|\bHTTP(?:/[\d.]+)?\s+[1-5]\d{2}\b|Expected[: ]+[1-5]\d{2}\b|\.status\(\)`)
	assertionFailure = regexp.MustCompile(`(?m)^\s*error:\s*Assert\b|\bAssertionError\b|\bexpect\(|\bExpected[: ]|\bReceived[: ]|\bjsonpath\b|^\s*Error:`)
	hurlFailureAt    = regexp.MustCompile(`(?m)-->\s+(\S+?):(\d+)(?::\d+)?\s*$`)
	specFailureAt    = regexp.MustCompile(`([\w./~-]+\.(?:spec|test)\.[cm]?[jt]sx?):(\d+)(?::\d+)?`)
	curlFailureWait  = regexp.MustCompile(`Operation timed out after (\d+) milliseconds`)
	playwrightWait   = regexp.MustCompile(`\bTimeout (\d+)ms exceeded`)
)

// ClassifyRunFailure reads one diagnostic block. An observed transport error
// takes precedence over an assertion the runner never reached.
func ClassifyRunFailure(text string) *RunFailureClass {
	for _, item := range connectionFailures {
		if item.pattern.MatchString(text) {
			return &RunFailureClass{Kind: RunFailureConnection, Connection: item.kind,
				At: runFailureLocation(text), Seconds: runFailureSeconds(text)}
		}
	}
	switch {
	case statusFailure.MatchString(text):
		return &RunFailureClass{Kind: RunFailureStatus, At: runFailureLocation(text)}
	case assertionFailure.MatchString(text):
		return &RunFailureClass{Kind: RunFailureAssertion, At: runFailureLocation(text)}
	default:
		return nil
	}
}

func runFailureLocation(text string) string {
	for _, pattern := range []*regexp.Regexp{hurlFailureAt, specFailureAt} {
		if result := pattern.FindStringSubmatch(text); result != nil {
			return result[1] + ":" + result[2]
		}
	}
	return ""
}

func runFailureSeconds(text string) *int {
	for _, pattern := range []*regexp.Regexp{curlFailureWait, playwrightWait} {
		for _, match := range pattern.FindAllStringSubmatchIndex(text, -1) {
			if pattern == playwrightWait && strings.HasSuffix(text[:match[0]], "Test ") {
				continue
			}
			milliseconds, err := strconv.Atoi(text[match[2]:match[3]])
			if err == nil {
				seconds := milliseconds / 1000
				if milliseconds%1000 >= 500 {
					seconds++
				}
				return &seconds
			}
		}
	}
	return nil
}

// AllConnectionFailures requires at least one failure and complete evidence
// that each reported failure was confined to the transport layer.
func AllConnectionFailures(failures []*RunFailureClass) bool {
	for _, failure := range failures {
		if failure == nil || failure.Kind != RunFailureConnection {
			return false
		}
	}
	return len(failures) > 0
}

var (
	failureColor = regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]`)
	failureLines = []*regexp.Regexp{
		regexp.MustCompile(`\b(?:\w*Error|AssertionError):`),
		regexp.MustCompile(`^\s*Locator:`),
		regexp.MustCompile(`^\s*[-+]?\s*Expected\b`),
		regexp.MustCompile(`^\s*[-+]?\s*Received\b`),
		regexp.MustCompile(`^\s*(?:- )?waiting for\b`),
	}
)

// BoundedFailureText keeps the most actionable lines of a diagnostic within
// the given character limit.
func BoundedFailureText(text string, limit int) string {
	if limit <= 0 {
		return ""
	}
	plain := failureColor.ReplaceAllString(text, "")
	if utf8.RuneCountInString(plain) <= limit {
		return plain
	}
	const notice = "\n… [failure details truncated]"
	room := limit - utf8.RuneCountInString(notice)
	if room <= 0 {
		return string([]rune(notice)[:limit])
	}
	lines := strings.Split(plain, "\n")
	var selected []int
	for _, pattern := range failureLines {
		for index, line := range lines {
			if pattern.MatchString(line) {
				if !slices.Contains(selected, index) {
					selected = append(selected, index)
				}
				break
			}
		}
	}
	slices.Sort(selected)
	lineLimit := max(1, room/max(1, len(selected))-1)
	critical := make([]string, 0, len(selected))
	for _, index := range selected {
		line := []rune(lines[index])
		if len(line) > lineLimit {
			line = append(line[:lineLimit-1], '…')
		}
		critical = append(critical, string(line))
	}
	required := []rune(strings.Join(critical, "\n"))
	if len(required) >= room {
		return string(required[:room]) + notice
	}
	var rest []string
	for index, line := range lines {
		if !slices.Contains(selected, index) {
			rest = append(rest, line)
		}
	}
	context := []rune(strings.TrimSpace(strings.Join(rest, "\n")))
	if len(context) == 0 {
		return string(required) + notice
	}
	if len(required) != 0 {
		contextRoom := room - len(required) - 1
		if contextRoom <= 0 {
			return string(required) + notice
		}
		return string(required) + "\n" + string(context[:min(len(context), contextRoom)]) + notice
	}
	return string(context[:min(len(context), room)]) + notice
}
