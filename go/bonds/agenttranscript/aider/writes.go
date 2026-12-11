package aider

import (
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type edit struct{ path, previous, replacement string }

var fenceOpener = regexp.MustCompile(`^(\x60{3,})`)

func editBlocks(text string) []edit {
	lines := strings.Split(text, "\n")
	var result []edit
	for i := 0; i < len(lines); i++ {
		if strings.TrimSpace(lines[i]) != "<<<<<<< SEARCH" {
			continue
		}
		var name string
		for j := i - 1; j >= 0 && j >= i-3; j-- {
			line := strings.TrimSpace(lines[j])
			if line == "" || fenceOpener.MatchString(line) {
				continue
			}
			name = strings.TrimRight(strings.TrimLeft(line, "*`# \t"), "*`: \t")
			break
		}
		start := i + 1
		separator := start
		for separator < len(lines) && strings.TrimSpace(lines[separator]) != "=======" {
			separator++
		}
		end := separator + 1
		for end < len(lines) && strings.TrimSpace(lines[end]) != ">>>>>>> REPLACE" {
			end++
		}
		if name != "" && end < len(lines) {
			result = append(result, edit{name, strings.Join(lines[start:separator], "\n"), strings.Join(lines[separator+1:end], "\n")})
		}
		i = end
	}
	return result
}

func wholeFile(text, path string) (string, bool) {
	lines := strings.Split(text, "\n")
	for i := 0; i < len(lines)-1; i++ {
		fence := fenceOpener.FindString(strings.TrimSpace(lines[i+1]))
		if strings.TrimSpace(lines[i]) != path || fence == "" {
			continue
		}
		for j := i + 2; j < len(lines); j++ {
			if strings.TrimSpace(lines[j]) == fence {
				return strings.Join(lines[i+2:j], "\n"), true
			}
		}
		return "", false
	}
	return "", false
}

func writes(text string, paths []string) []agenttranscript.FileWrite {
	edits := editBlocks(text)
	result := []agenttranscript.FileWrite{}
	for _, path := range paths {
		if path == "" {
			continue
		}
		before := len(result)
		for _, block := range edits {
			if block.path != path && !strings.HasSuffix(block.path, "/"+path) && !strings.HasSuffix(path, "/"+block.path) {
				continue
			}
			kind := agenttranscript.Edit
			if strings.TrimSpace(block.previous) == "" {
				kind = agenttranscript.Create
			}
			result = append(result, agenttranscript.FileWrite{Path: path, Kind: kind, Text: block.replacement, Complete: true})
		}
		if len(result) != before {
			continue
		}
		if content, ok := wholeFile(text, path); ok {
			result = append(result, agenttranscript.FileWrite{Path: path, Kind: agenttranscript.Create, Text: content, Complete: true})
		} else {
			result = append(result, agenttranscript.FileWrite{Path: path, Kind: agenttranscript.Edit})
		}
	}
	return result
}
