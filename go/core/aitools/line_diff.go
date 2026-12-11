package aitools

import "slices"

const maxLineDiffCells = 1 << 22

// LineChanges counts whole-line additions and removals, including replacements.
type LineChanges struct {
	Added   int `json:"added"`
	Removed int `json:"removed"`
}

// CountLineChanges compares line sequences. Large edits use an in-order common
// subsequence so the bounded calculation never understates the change count.
func CountLineChanges(before, after []string) LineChanges {
	shared := min(len(before), len(after))
	prefix, suffix := 0, 0
	for prefix < shared && before[prefix] == after[prefix] {
		prefix++
	}
	for suffix < shared-prefix && before[len(before)-suffix-1] == after[len(after)-suffix-1] {
		suffix++
	}
	matched := prefix + suffix + commonLineCount(before[prefix:len(before)-suffix], after[prefix:len(after)-suffix])
	return LineChanges{Added: len(after) - matched, Removed: len(before) - matched}
}

func commonLineCount(before, after []string) int {
	if len(before) == 0 || len(after) == 0 {
		return 0
	}
	if len(before) > maxLineDiffCells/len(after) {
		return orderedCommonLineCount(before, after)
	}
	if len(before) < len(after) {
		before, after = after, before
	}
	previous := make([]int, len(after)+1)
	current := make([]int, len(after)+1)
	for _, old := range before {
		for offset, added := range after {
			if old == added {
				current[offset+1] = previous[offset] + 1
			} else {
				current[offset+1] = max(current[offset], previous[offset+1])
			}
		}
		previous, current = current, previous
	}
	return previous[len(after)]
}

func orderedCommonLineCount(before, after []string) int {
	positions := make(map[string]int, len(before))
	for i, line := range before {
		if _, duplicate := positions[line]; duplicate {
			positions[line] = -1
		} else {
			positions[line] = i
		}
	}
	ends := make([]int, 0, min(len(before), len(after)))
	for _, line := range after {
		position, present := positions[line]
		if !present || position < 0 {
			continue
		}
		index, _ := slices.BinarySearch(ends, position)
		if index == len(ends) {
			ends = append(ends, position)
		} else {
			ends[index] = position
		}
	}
	return len(ends)
}
