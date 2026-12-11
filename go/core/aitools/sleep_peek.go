package aitools

import (
	"math"
	"path"
	"strconv"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

const MinPeekSleepSeconds = 5

type LeadingSleep struct {
	Seconds float64 `json:"seconds"`
	Rest    string  `json:"rest"`
}

// LeadingSleepPeek identifies an initial standalone sleep with literal durations.
// Parsing has no side effects.
func LeadingSleepPeek(command string) *LeadingSleep {
	file, err := syntax.NewParser(syntax.Variant(syntax.LangBash)).Parse(strings.NewReader(command), "")
	if err != nil || len(file.Stmts) == 0 {
		return nil
	}
	first := file.Stmts[0]
	rest := first.End().Offset()
	for {
		binary, ok := first.Cmd.(*syntax.BinaryCmd)
		if !ok {
			break
		}
		if first.Negated || len(first.Redirs) != 0 {
			return nil
		}
		first = binary.X
		if _, nested := first.Cmd.(*syntax.BinaryCmd); !nested {
			if binary.Op != syntax.AndStmt {
				return nil
			}
			rest = binary.OpPos.Offset() + 2
		}
	}
	call, ok := first.Cmd.(*syntax.CallExpr)
	if !ok || first.Negated || len(first.Redirs) != 0 || len(call.Assigns) != 0 || len(call.Args) < 2 {
		return nil
	}
	program, ok := commandLiteral(call.Args[0].Parts)
	if !ok || path.Base(program) != "sleep" {
		return nil
	}
	seconds := 0.0
	for _, argument := range call.Args[1:] {
		value, literal := commandLiteral(argument.Parts)
		if !literal || !timeoutArgument.MatchString(value) {
			return nil
		}
		part, err := strconv.ParseFloat(strings.TrimRight(value, "smhd"), 64)
		if err != nil {
			return nil
		}
		switch value[len(value)-1] {
		case 'm':
			part *= 60
		case 'h':
			part *= 60 * 60
		case 'd':
			part *= 24 * 60 * 60
		}
		seconds += part
	}
	if seconds < MinPeekSleepSeconds || math.IsInf(seconds, 0) || rest > uint(len(command)) {
		return nil
	}
	return &LeadingSleep{Seconds: seconds, Rest: strings.TrimSpace(command[rest:])}
}
