package aitools

import (
	"fmt"
	"regexp"
	"strings"
	"unicode"
)

// BrowserProbeLeak describes a top-level Playwright browser launch proven to have no cleanup path.
type BrowserProbeLeak struct {
	Variable string `json:"variable"`
}

// ForegroundBrowserProbe describes a foreground command directly executing a leaking probe script.
type ForegroundBrowserProbe struct {
	BrowserProbeLeak
	Script string `json:"script"`
}

const safeBrowserMethodPattern = `(?:newPage|newContext|version|isConnected|contexts|browserType|on|once|off|addListener|` +
	`removeListener|removeAllListeners|eventNames|listenerCount|rawListeners|setMaxListeners|` +
	`getMaxListeners|prependListener|prependOnceListener|startTracing|stopTracing)`

const playwrightPackagePattern = `(?:playwright-core|playwright|@playwright/test)`

var (
	probeLaunchCoreRE       = regexp.MustCompile(`(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*await\s+(?:([A-Za-z_$][\w$]*)\s*\.\s*)?(chromium|firefox|webkit)\s*\.\s*launch\s*\(`)
	probeExplicitExitRE     = regexp.MustCompile(`\bprocess\s*\.\s*exit\s*\(`)
	probeThrowCoreRE        = regexp.MustCompile(`throw\b`)
	probeIndirectCodeRE     = regexp.MustCompile(`\b(?:eval|new\s+Function)\s*\(|\bimport\s*\(`)
	probePersistentIntentRE = regexp.MustCompile(`\bsetInterval\s*\(|\bwhile\s*\(\s*true\s*\)|\bfor\s*\(\s*;\s*;\s*\)|\bprocess\s*\.\s*(?:on|once)\s*\(|\.\s*(?:connectOverCDP|launchServer|launchPersistentContext|connect)\s*\(|\.\s*listen\s*\(`)
	probeDisposalScopeRE    = regexp.MustCompile(`\b(?:await\s+)?using\s+[A-Za-z_$][\w$]*\s*=`)
	probeAnyCleanupRE       = regexp.MustCompile(`\.\s*(?:close|disconnect|dispose)\s*\(|[A-Za-z_$][\w$]*\s*\[\s*['"](?:close|disconnect|dispose)['"]\s*\]`)
	probeCleanupHintRE      = regexp.MustCompile(`(?i)cleanup|teardown|close|dispose|shutdown|quit`)
	probeNamedImportRE      = regexp.MustCompile(`\bimport\s*\{([^}]*)\}\s*from\s*['"]` + playwrightPackagePattern + `['"]`)
	probeNamedRequireRE     = regexp.MustCompile(`\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*['"]` + playwrightPackagePattern + `['"]\s*\)`)
	probeNsImportRE         = regexp.MustCompile(`\bimport\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s*['"]` + playwrightPackagePattern + `['"]`)
	probeNsRequireRE        = regexp.MustCompile(`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*['"]` + playwrightPackagePattern + `['"]\s*\)`)
	probeAnyImportRE        = regexp.MustCompile(`\bimport\s+([^;]*?)\s+from\s*['"]([^'"]+)['"]`)
	probeAnyRequireRE       = regexp.MustCompile(`\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)`)
)

func isIdentOrDotByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_' || b == '$' || b == '.'
}

func isIdentByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_' || b == '$'
}

func braceDepthAt(code string, at int) int {
	depth := 0
	for i := 0; i < at && i < len(code); i++ {
		if code[i] == '{' {
			depth++
		} else if code[i] == '}' && depth > 0 {
			depth--
		}
	}
	return depth
}

func topLevelThrow(code string) bool {
	for _, loc := range probeThrowCoreRE.FindAllStringIndex(code, -1) {
		if loc[0] > 0 && isIdentOrDotByte(code[loc[0]-1]) {
			continue
		}
		if braceDepthAt(code, loc[0]) == 0 {
			return true
		}
	}
	return false
}

func startsLine(code string, at int) bool {
	for i := at - 1; i >= 0; i-- {
		if code[i] == '\n' {
			return true
		}
		if !unicode.IsSpace(rune(code[i])) {
			return false
		}
	}
	return true
}

func countProbeOccurrences(code, variable string) int {
	re := regexp.MustCompile(regexp.QuoteMeta(variable))
	count := 0
	for _, loc := range re.FindAllStringIndex(code, -1) {
		if loc[0] > 0 && isIdentOrDotByte(code[loc[0]-1]) {
			continue
		}
		if loc[1] < len(code) && isIdentByte(code[loc[1]]) {
			continue
		}
		count++
	}
	return count
}

func countProbeSafeCalls(code, variable string) int {
	re := regexp.MustCompile(regexp.QuoteMeta(variable) + `\s*\.\s*` + safeBrowserMethodPattern + `\s*\(`)
	count := 0
	for _, loc := range re.FindAllStringIndex(code, -1) {
		if loc[0] > 0 && isIdentOrDotByte(code[loc[0]-1]) {
			continue
		}
		count++
	}
	return count
}

func probeLocallyDeclared(code, name string) bool {
	re := regexp.MustCompile(`\b(?:const|let|var|function|class)\s+` + regexp.QuoteMeta(name))
	for _, loc := range re.FindAllStringIndex(code, -1) {
		if loc[1] < len(code) && isIdentByte(code[loc[1]]) {
			continue
		}
		return true
	}
	return false
}

func namedPlaywrightBinding(code, name string) bool {
	for _, m := range probeNamedImportRE.FindAllStringSubmatch(code, -1) {
		for _, part := range strings.Split(m[1], ",") {
			if strings.TrimSpace(part) == name {
				return true
			}
		}
	}
	for _, m := range probeNamedRequireRE.FindAllStringSubmatch(code, -1) {
		for _, part := range strings.Split(m[1], ",") {
			if strings.TrimSpace(part) == name {
				return true
			}
		}
	}
	return false
}

func namespacePlaywrightBinding(code, name string) bool {
	for _, m := range probeNsImportRE.FindAllStringSubmatch(code, -1) {
		if m[1] == name {
			return true
		}
	}
	for _, m := range probeNsRequireRE.FindAllStringSubmatch(code, -1) {
		if m[1] == name {
			return true
		}
	}
	return false
}

func playwrightEngine(code, qualifier, engine string) bool {
	if qualifier == "" {
		if probeLocallyDeclared(code, engine) {
			return false
		}
		return namedPlaywrightBinding(code, engine)
	}
	if probeLocallyDeclared(code, qualifier) {
		return false
	}
	return namedPlaywrightBinding(code, qualifier) || namespacePlaywrightBinding(code, qualifier)
}

func importsCleanupHelper(code string) bool {
	for _, m := range probeAnyImportRE.FindAllStringSubmatch(code, -1) {
		if probeCleanupHintRE.MatchString(m[1]) || probeCleanupHintRE.MatchString(m[2]) {
			return true
		}
	}
	for _, m := range probeAnyRequireRE.FindAllStringSubmatch(code, -1) {
		if probeCleanupHintRE.MatchString(m[1]) {
			return true
		}
	}
	return false
}

// StandaloneBrowserLeak detects a top-level Playwright browser launch in source
// that is proven never to close or exit, returning nil when clean or ambiguous.
func StandaloneBrowserLeak(source string) *BrowserProbeLeak {
	if strings.TrimSpace(source) == "" {
		return nil
	}
	code := CodeWithModuleSpecifiers(source)
	if probeExplicitExitRE.MatchString(code) || topLevelThrow(code) || probeIndirectCodeRE.MatchString(code) {
		return nil
	}
	if probePersistentIntentRE.MatchString(code) || probeDisposalScopeRE.MatchString(code) {
		return nil
	}
	if probeAnyCleanupRE.MatchString(code) || importsCleanupHelper(code) {
		return nil
	}
	for _, idx := range probeLaunchCoreRE.FindAllStringSubmatchIndex(code, -1) {
		start := idx[0]
		if start > 0 && isIdentOrDotByte(code[start-1]) {
			continue
		}
		variable := ""
		if idx[2] >= 0 && idx[3] >= 0 {
			variable = code[idx[2]:idx[3]]
		}
		qualifier := ""
		if idx[4] >= 0 && idx[5] >= 0 {
			qualifier = code[idx[4]:idx[5]]
		}
		engine := ""
		if idx[6] >= 0 && idx[7] >= 0 {
			engine = code[idx[6]:idx[7]]
		}
		if variable == "" || engine == "" {
			continue
		}
		if braceDepthAt(code, start) != 0 {
			continue
		}
		if !startsLine(code, start) {
			continue
		}
		if !playwrightEngine(code, qualifier, engine) {
			continue
		}
		total := countProbeOccurrences(code, variable)
		direct := countProbeSafeCalls(code, variable)
		if total == direct+1 {
			return &BrowserProbeLeak{Variable: variable}
		}
	}
	return nil
}

// BrowserProbeRefusal formats the refusal message for a foreground leaking browser probe.
func BrowserProbeRefusal(probe ForegroundBrowserProbe, budgetSeconds int, piped bool) string {
	out := fmt.Sprintf(
		"`%s` binds the launched browser to `%s`. "+
			"This probe launches a browser and never closes it, so Node will stay alive after its last "+
			"statement. Put the page work in try { … } finally { await "+
			"%s.close() }, or use a Playwright test whose browser fixture is cleaned up by "+
			"the runner. "+
			"Run in the foreground it would hold this tool for its whole %d s budget and "+
			"return nothing.",
		probe.Script, probe.Variable, probe.Variable, budgetSeconds,
	)
	if piped {
		out += " Its `| tail` pipe would also withhold its output until it exits: run it without the pipe so its progress streams."
	}
	return out
}

// BrowserProbeOverBudgetAdvice formats the over-budget advice for a leaking browser probe.
func BrowserProbeOverBudgetAdvice(probe ForegroundBrowserProbe) string {
	return fmt.Sprintf(
		"`%s` binds the launched browser to `%s`. "+
			"This probe launches a browser and never closes it, so Node will stay alive after its last "+
			"statement. It is not a bigger unit to split, and starting it in the background only moves the "+
			"hang. Put the page work in try { … } finally { await "+
			"%s.close() }, or use a Playwright test whose browser fixture is cleaned up by "+
			"the runner.",
		probe.Script, probe.Variable, probe.Variable,
	)
}
