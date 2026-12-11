package aitools

import (
	"path"
	"regexp"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

var timeoutArgument = regexp.MustCompile(`^[0-9]+(?:\.[0-9]+)?[smhd]?$`)

var knownShellUtilities = strings.Fields(`[ : awk base64 basename cat cd chmod chown column comm cp cut date df diff dirname du echo egrep export expr false fgrep file fold grep head hostname id jq kill less ln ls md5sum mkdir mktemp more mv nl od paste printf pwd readlink realpath rev rg rm rmdir seq set sha256sum sleep sort stat tac tail tee test touch tr true type uname uniq unset wait wc which whoami xxd`)

// CommandRunsNoTests reports whether the script invokes a known test runner only
// in informational modes. Parsing never expands variables or executes a command.
func CommandRunsNoTests(command string) bool {
	file, err := syntax.NewParser(syntax.Variant(syntax.LangBash)).Parse(strings.NewReader(command), "")
	if err != nil {
		return false
	}
	foundRunner, allInformational := false, true
	syntax.Walk(file, func(node syntax.Node) bool {
		if !allInformational {
			return false
		}
		switch statement := node.(type) {
		case *syntax.FuncDecl:
			// A local function can shadow any of the command names below.
			allInformational = false
			return false
		case *syntax.CallExpr:
			if len(statement.Args) == 0 {
				return true
			}
			words := make([]string, len(statement.Args))
			static := true
			for index, argument := range statement.Args {
				var literal bool
				words[index], literal = commandLiteral(argument.Parts)
				static = static && literal
			}
			words = runnerArguments(words)
			if len(words) == 0 {
				allInformational = false
				return false
			}
			program := path.Base(words[0])
			switch program {
			case "playwright", "hurl", "vitest":
				foundRunner = true
				allInformational = static && informationalInvocation(program, words[1:])
			default:
				allInformational = slices.Contains(knownShellUtilities, program)
			}
		}
		return allInformational
	})
	return foundRunner && allInformational
}

func commandLiteral(parts []syntax.WordPart) (string, bool) {
	var result strings.Builder
	for _, part := range parts {
		switch word := part.(type) {
		case *syntax.Lit:
			result.WriteString(word.Value)
		case *syntax.SglQuoted:
			if word.Dollar {
				return "", false
			}
			result.WriteString(word.Value)
		case *syntax.DblQuoted:
			if word.Dollar {
				return "", false
			}
			literal, ok := commandLiteral(word.Parts)
			if !ok {
				return "", false
			}
			result.WriteString(literal)
		default:
			return "", false
		}
	}
	return result.String(), true
}

func runnerArguments(words []string) []string {
	for len(words) > 0 {
		switch path.Base(words[0]) {
		case "env":
			words = words[1:]
			for len(words) > 0 && (words[0] == "-i" || words[0] == "--ignore-environment" || strings.Contains(words[0], "=")) {
				words = words[1:]
			}
		case "timeout":
			words = timeoutCommand(words[1:])
		case "npx", "bunx":
			words = packageRunnerCommand(words[1:])
		case "npm", "pnpm", "yarn", "bun":
			if len(words) < 2 || words[1] != "exec" && words[1] != "dlx" {
				return words
			}
			words = packageRunnerCommand(words[2:])
		case "node":
			if len(words) < 2 {
				return words
			}
			file := "/" + strings.TrimLeft(words[1], "./")
			switch {
			case strings.HasSuffix(file, "/node_modules/playwright/cli.js"), strings.HasSuffix(file, "/node_modules/@playwright/test/cli.js"):
				return append([]string{"playwright"}, words[2:]...)
			case strings.HasSuffix(file, "/node_modules/vitest/vitest.mjs"):
				return append([]string{"vitest"}, words[2:]...)
			default:
				return words
			}
		default:
			return words
		}
		if len(words) > 0 && words[0] == "--" {
			words = words[1:]
		}
	}
	return nil
}

func packageRunnerCommand(words []string) []string {
	for len(words) > 0 {
		switch words[0] {
		case "-y", "--yes", "--no", "--no-install", "--quiet":
			words = words[1:]
		case "-p", "--package":
			if len(words) < 2 {
				return nil
			}
			words = words[2:]
		default:
			if !strings.HasPrefix(words[0], "--package=") {
				return words
			}
			words = words[1:]
		}
	}
	return nil
}

func timeoutCommand(words []string) []string {
	for len(words) > 0 {
		switch words[0] {
		case "--", "--foreground", "--preserve-status", "--verbose":
			words = words[1:]
		case "-k", "--kill-after", "-s", "--signal":
			if len(words) < 2 {
				return nil
			}
			words = words[2:]
		default:
			if timeoutArgument.MatchString(words[0]) {
				return words[1:]
			}
			if !strings.HasPrefix(words[0], "--signal=") && !strings.HasPrefix(words[0], "--kill-after=") {
				return nil
			}
			words = words[1:]
		}
	}
	return nil
}

func informationalInvocation(runner string, arguments []string) bool {
	if len(arguments) != 0 {
		switch {
		case runner == "playwright" && slices.Contains([]string{"show-report", "show-trace", "codegen", "install", "merge-reports"}, arguments[0]):
			return true
		case runner == "vitest" && arguments[0] == "list":
			return true
		}
	}
	for index := 0; index < len(arguments); index++ {
		switch arguments[index] {
		case "--":
			return false
		case "--help", "-h", "--version":
			return true
		case "--list":
			if runner != "hurl" {
				return true
			}
		case "--dry-run":
			if runner == "playwright" {
				return true
			}
		case "-c", "--config", "-g", "--grep", "--grep-invert", "--project", "--reporter", "-H", "--header":
			index++
		}
	}
	return false
}
