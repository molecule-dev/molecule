package aitools

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestClassifyRunFailureUsesObservedLayer(t *testing.T) {
	wait := 20
	for _, example := range []struct {
		name, output string
		want         RunFailureClass
	}{
		{"curl", "error: HTTP connection\n --> hurl/go-api.hurl:54:6\n (28) Operation timed out after 20002 milliseconds with 0 bytes received",
			RunFailureClass{Kind: RunFailureConnection, Connection: ConnectionTimeout, Seconds: &wait, At: "hurl/go-api.hurl:54"}},
		{"status", "error: Assert status code\n --> hurl/go-api.hurl:62:6\n HTTP 409\n actual value is <422>",
			RunFailureClass{Kind: RunFailureStatus, At: "hurl/go-api.hurl:62"}},
		{"body", "error: Assert failure\n --> hurl/go-api.hurl:113:0\n jsonpath actual value differs",
			RunFailureClass{Kind: RunFailureAssertion, At: "hurl/go-api.hurl:113"}},
		{"browser", "[chromium] e2e/go-article.spec.ts:12:3\nTest Timeout 30000ms exceeded\nError: page.goto: net::ERR_CONNECTION_REFUSED",
			RunFailureClass{Kind: RunFailureConnection, Connection: ConnectionRefused, At: "e2e/go-article.spec.ts:12"}},
		{"dns", "Error: getaddrinfo ENOTFOUND example.invalid", RunFailureClass{Kind: RunFailureConnection, Connection: ConnectionDNS}},
		{"tls", "Error: net::ERR_CERT_AUTHORITY_INVALID", RunFailureClass{Kind: RunFailureConnection, Connection: ConnectionTLS}},
	} {
		t.Run(example.name, func(t *testing.T) {
			got := ClassifyRunFailure(example.output)
			if got == nil || got.Kind != example.want.Kind || got.Connection != example.want.Connection || got.At != example.want.At ||
				(got.Seconds == nil) != (example.want.Seconds == nil) || got.Seconds != nil && *got.Seconds != *example.want.Seconds {
				t.Fatalf("failure was classified as %+v, expected %+v", got, example.want)
			}
		})
	}
	if ClassifyRunFailure("Timeout 5000ms exceeded\n - waiting for a locator") != nil || ClassifyRunFailure("Success: go fixture") != nil {
		t.Fatal("an opaque runner result was incorrectly classified")
	}
	transport := ClassifyRunFailure("Error: ECMAScript ECONNRESET")
	assertion := ClassifyRunFailure("AssertionError: expected a visible label")
	if !AllConnectionFailures([]*RunFailureClass{transport}) || AllConnectionFailures([]*RunFailureClass{transport, assertion}) ||
		AllConnectionFailures([]*RunFailureClass{transport, nil}) || AllConnectionFailures(nil) {
		t.Fatal("a mixed or empty set of diagnostics was treated as transport-only")
	}
}

func TestBoundedFailureTextPrioritizesDiagnostics(t *testing.T) {
	const limit = 180
	largeValue := strings.Repeat("ñ", 500)
	text := "\x1b[31mAssertionError: go failed\x1b[0m\n" + strings.Repeat("go call log\n", 100) +
		"Locator: go submit\n- Expected: " + largeValue + "\n+ Received: go hidden\n- waiting for go control\n"
	result := BoundedFailureText(text, limit)
	if !utf8.ValidString(result) || utf8.RuneCountInString(result) > limit || strings.Contains(result, "\x1b") ||
		!strings.Contains(result, "AssertionError: go failed") || !strings.Contains(result, "Locator: go submit") ||
		!strings.Contains(result, "Expected:") || !strings.Contains(result, "Received:") || !strings.HasSuffix(result, "[failure details truncated]") {
		t.Fatal("bounded diagnostic lost essential details or exceeded its character budget")
	}
	if tiny := BoundedFailureText(text, 4); utf8.RuneCountInString(tiny) > 4 || BoundedFailureText(text, 0) != "" {
		t.Fatal("bounded diagnostic exceeded a small or empty character budget")
	}
}

func TestBoundedFailureTextOmitsStrayNewlineWhenNoContextFits(t *testing.T) {
	const notice = "\n… [failure details truncated]"
	const critical = "Error: boom"
	const longContext = "context line that is definitely too long to fit inside the budget"
	// Exact boundary: room == len(critical) + 1 (only 1 rune left, which cannot fit '\n' + any context rune).
	limit := utf8.RuneCountInString(critical) + 1 + utf8.RuneCountInString(notice)
	got := BoundedFailureText(critical+"\n"+longContext, limit)
	want := critical + notice
	if got != want {
		t.Fatalf("stray newline emitted when zero context fits: got=%q want=%q", got, want)
	}
	// With one additional rune of room, '\n' + 1 rune of context fits cleanly within limit.
	gotWithContext := BoundedFailureText(critical+"\n"+longContext, limit+1)
	if gotWithContext != critical+"\nc"+notice || utf8.RuneCountInString(gotWithContext) != limit+1 {
		t.Fatalf("single context rune boundary failed: got=%q", gotWithContext)
	}
}
