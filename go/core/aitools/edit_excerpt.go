package aitools

import (
	"fmt"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/internal/wiretext"
)

const editContextLines = 3
const editExcerptMaxLines = 60
const editExcerptLineUnits = 240
const writeEchoMaxLines = 40
const writeEchoMaxUnits = 3000

type charSpan struct {
	start, end int
}

func countFileLines(content string) int {
	if content == "" {
		return 0
	}
	return strings.Count(content, "\n") + 1
}

func wireLength(text string) int {
	length := 0
	for _, char := range text {
		length += utf16.RuneLen(char)
	}
	return length
}

func changedSpan(before, after string) (charSpan, bool) {
	if before == after {
		return charSpan{}, false
	}
	left, right := utf16.Encode([]rune(before)), utf16.Encode([]rune(after))
	common := min(len(left), len(right))
	prefix := 0
	for prefix < common && left[prefix] == right[prefix] {
		prefix++
	}
	suffix := 0
	for suffix < common-prefix && left[len(left)-1-suffix] == right[len(right)-1-suffix] {
		suffix++
	}
	return charSpan{start: prefix, end: len(right) - suffix}, true
}

// addChangeSpan keeps earlier changes in the newest text's UTF-16 coordinates.
func addChangeSpan(spans []charSpan, before, after string) []charSpan {
	change, changed := changedSpan(before, after)
	if !changed {
		return spans
	}
	delta := wireLength(after) - wireLength(before)
	previousEnd := change.end - delta
	previousStart := change.start
	result := make([]charSpan, 0, len(spans)+1)
	for _, span := range spans {
		switch {
		case span.end < previousStart:
			result = append(result, span)
		case span.start > previousEnd:
			result = append(result, charSpan{start: span.start + delta, end: span.end + delta})
		default:
			change.start = min(change.start, span.start)
			if span.end > previousEnd {
				change.end = max(change.end, span.end+delta)
			}
		}
	}
	result = append(result, change)
	slices.SortFunc(result, func(a, b charSpan) int { return a.start - b.start })
	return result
}

func renderEditExcerpt(content string, spans []charSpan) string {
	if content == "" || len(spans) == 0 {
		return ""
	}
	lines := strings.Split(content, "\n")
	type lineRange struct{ first, last int }
	ranges := make([]lineRange, 0, len(spans))
	starts := make([]int, len(lines))
	for i, line := range lines[:len(lines)-1] {
		starts[i+1] = starts[i] + wireLength(line) + 1
	}
	lineAt := func(offset int) int {
		return max(1, sort.Search(len(starts), func(i int) bool { return starts[i] > offset }))
	}
	for _, span := range spans {
		first := max(1, lineAt(span.start)-editContextLines)
		last := min(len(lines), lineAt(max(span.start, span.end-1))+editContextLines)
		if i := len(ranges) - 1; i >= 0 && first <= ranges[i].last+1 {
			ranges[i].last = max(ranges[i].last, last)
		} else {
			ranges = append(ranges, lineRange{first, last})
		}
	}
	var rows, elided []string
	budget := editExcerptMaxLines
	for _, region := range ranges {
		if budget == 0 {
			if region.first == region.last {
				elided = append(elided, strconv.Itoa(region.first))
			} else {
				elided = append(elided, fmt.Sprintf("%d-%d", region.first, region.last))
			}
			continue
		}
		if len(rows) > 0 {
			rows = append(rows, "…")
		}
		size := region.last - region.first + 1
		if size <= budget {
			rows = appendNumberedLines(rows, lines, region.first, region.last)
			budget -= size
			continue
		}
		head := (budget + 1) / 2
		tail := budget - head
		rows = appendNumberedLines(rows, lines, region.first, region.first+head-1)
		lastOmitted := region.last - tail
		rows = append(rows, fmt.Sprintf("… (lines %d-%d not shown)", region.first+head, lastOmitted))
		rows = appendNumberedLines(rows, lines, lastOmitted+1, region.last)
		budget = 0
	}
	if len(elided) > 0 {
		rows = append(rows, "… (also edited, not shown: lines "+strings.Join(elided, ", ")+")")
	}
	return strings.Join(rows, "\n")
}

func renderSmallFile(content string) string {
	total := countFileLines(content)
	if total == 0 || total > writeEchoMaxLines || wireLength(content) > writeEchoMaxUnits {
		return ""
	}
	return strings.Join(appendNumberedLines(nil, strings.Split(content, "\n"), 1, total), "\n")
}

func appendNumberedLines(rows, lines []string, first, last int) []string {
	for number := first; number <= last; number++ {
		line := lines[number-1]
		prefix, truncated := wiretext.Prefix(line, editExcerptLineUnits)
		if truncated {
			line = fmt.Sprintf("%s… (+%d chars)", prefix, wireLength(line)-wireLength(prefix))
		}
		rows = append(rows, strconv.Itoa(number)+": "+line)
	}
	return rows
}
