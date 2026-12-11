package aitools

import (
	"slices"
	"strconv"
	"testing"
)

func TestCountLineChanges(t *testing.T) {
	large := make([]string, 3000)
	for index := range large {
		large[index] = "go-line-" + strconv.Itoa(index)
	}
	rotated := append(slices.Clone(large[1500:]), large[:1500]...)
	repeated := make([]string, len(large))
	for i := range repeated {
		repeated[i] = "go-repeat"
	}
	shifted := append([]string{"go-new-leading-line"}, repeated[:len(repeated)-2]...)
	shifted = append(shifted, "go-new-trailing-line")
	for _, test := range []struct {
		name          string
		before, after []string
		want          LineChanges
	}{
		{"empty", nil, nil, LineChanges{}},
		{"new file", nil, []string{"A", "B"}, LineChanges{Added: 2}},
		{"last line removed", []string{"A", ""}, []string{"A"}, LineChanges{Removed: 1}},
		{"replacement", []string{"A", "B", "C"}, []string{"A", "D", "C"}, LineChanges{Added: 1, Removed: 1}},
		{"moves and duplicates", []string{"A", "B", "A", "C", "D"}, []string{"A", "C", "B", "A", "D"}, LineChanges{Added: 1, Removed: 1}},
		{"large rotation", large, rotated, LineChanges{Added: 1500, Removed: 1500}},
		{"large repeated lines", repeated, shifted, LineChanges{Added: 3000, Removed: 3000}},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := CountLineChanges(test.before, test.after); got != test.want {
				t.Fatalf("line changes = %+v, want %+v", got, test.want)
			}
		})
	}
}
