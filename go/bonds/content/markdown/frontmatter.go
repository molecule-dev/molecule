package markdown

import (
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"strconv"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

func splitFrontMatter(text, path string) (front, body string, err error) {
	text = strings.TrimPrefix(text, "\uFEFF")
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	if strings.TrimSpace(lines[0]) != "---" {
		return "", text, nil
	}
	for i, line := range lines[1:] {
		if strings.TrimSpace(line) == "---" {
			start := i + 2
			if start < len(lines) && lines[start] == "" {
				start++
			}
			return strings.Join(lines[1:i+1], "\n"), strings.Join(lines[start:], "\n"), nil
		}
	}
	return "", "", invalid(path, "front matter opened with --- but never closed", 1)
}

var lineNumber = regexp.MustCompile(`\bline (\d+)`)

func invalidYAML(path string, err error) error {
	message, _, _ := strings.Cut(err.Error(), "\n")
	var line int
	if found := lineNumber.FindStringSubmatch(message); len(found) == 2 {
		line, _ = strconv.Atoi(found[1])
		line++
	}
	return invalid(path, "front matter is not valid YAML: "+message, line)
}

func parseFrontMatter(raw, path string) (map[string]any, error) {
	fields := map[string]any{}
	if strings.TrimSpace(raw) == "" {
		return fields, nil
	}
	decoder := yaml.NewDecoder(strings.NewReader(raw))
	var document yaml.Node
	if err := decoder.Decode(&document); err != nil {
		if !errors.Is(err, io.EOF) {
			return nil, invalidYAML(path, err)
		}
		return nil, invalid(path, "front matter must be a YAML mapping (key: value lines)", 2)
	}
	if len(document.Content) != 1 || document.Content[0].Kind != yaml.MappingNode {
		return nil, invalid(path, "front matter must be a YAML mapping (key: value lines)", 2)
	}
	if err := decoder.Decode(new(yaml.Node)); !errors.Is(err, io.EOF) {
		if err == nil {
			return nil, invalid(path, "front matter must be a single YAML document", 2)
		}
		return nil, invalidYAML(path, err)
	}
	keepImplicitDatesAsText(&document)
	if err := document.Decode(&fields); err != nil {
		return nil, invalidYAML(path, err)
	}
	return fields, nil
}

func keepImplicitDatesAsText(node *yaml.Node) {
	if node.Kind == yaml.ScalarNode && node.ShortTag() == "!!timestamp" && node.Style&yaml.TaggedStyle == 0 {
		node.Tag = "!!str"
	}
	for _, child := range node.Content {
		keepImplicitDatesAsText(child)
	}
}

func normalizeDate(raw any, path, field string) (string, error) {
	const iso = "2006-01-02T15:04:05.000Z"
	switch date := raw.(type) {
	case nil:
		return "", nil
	case time.Time:
		return date.UTC().Format(iso), nil
	case string:
		if date == "" {
			return "", nil
		}
		for _, layout := range []string{time.RFC3339Nano, time.DateOnly, time.DateTime, "2006-01-02T15:04:05", "2006-01-02T15:04", time.RFC1123, time.RFC1123Z, "2006-01", "2006"} {
			if parsed, err := time.Parse(layout, strings.TrimSpace(date)); err == nil {
				return parsed.UTC().Format(iso), nil
			}
		}
	}
	encoded, _ := json.Marshal(raw)
	return "", invalid(path, field+" is not a date: "+string(encoded), 0)
}
