package aitools

import (
	"context"
	"fmt"
	"regexp"
	"strings"
)

// DiscoveredSkill is an alias for SkillEntry for backward compatibility with TS exports.
type DiscoveredSkill = SkillEntry

var promptToolDescriptions = map[string]string{
	"list_files":       "Browse the file tree",
	"read_file":        "Read any source file",
	"write_file":       "Create or overwrite files (full content)",
	"edit_file":        "Make targeted search-and-replace edits (preferred for small changes)",
	"search_files":     "Search for text patterns across files (grep)",
	"find_files":       `Find files by name/glob pattern recursively (a pattern with "/" matches the path)`,
	"create_directory": "Create directories (with parents)",
	"rename_file":      "Rename or move files and directories",
	"delete_file":      "Remove files",
	"exec_command":     "Run shell commands (build checks, npm, verification)",
	"save_plan":        "Save an implementation plan as markdown",
	"load_skill":       "Load a skill guide for detailed reference on a topic",
}

var (
	skillFrontmatterRE = regexp.MustCompile(`(?s)^---\n(.*?)\n---`)
	skillHeadingRE     = regexp.MustCompile(`(?m)^#\s+(.+)`)
	skillNameFieldRE   = regexp.MustCompile(`(?m)^name:\s*(.+)$`)
	skillDescFieldRE   = regexp.MustCompile(`(?m)^description:\s*(.+)$`)
)

// DiscoverSkills scans .agents/skills/ and .claude/skills/ in backend.ProjectRoot for
// SKILL.md files and extracts name/description from YAML frontmatter (or first heading).
func DiscoverSkills(ctx context.Context, backend ExecutionBackend) ([]SkillEntry, error) {
	if backend == nil {
		return nil, nil
	}
	root := backend.ProjectRoot()
	var skills []SkillEntry
	for _, skillDir := range []string{".agents/skills", ".claude/skills"} {
		dirPath := root + "/" + skillDir
		entries, err := backend.ReadDir(ctx, dirPath)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if entry.Type != "directory" {
				continue
			}
			skillMDPath := dirPath + "/" + entry.Name + "/SKILL.md"
			content, err := backend.ReadFile(ctx, skillMDPath)
			if err != nil {
				continue
			}
			fm := skillFrontmatterRE.FindStringSubmatch(content)
			if fm == nil {
				desc := entry.Name
				if hm := skillHeadingRE.FindStringSubmatch(content); hm != nil {
					desc = strings.TrimSpace(hm[1])
				}
				skills = append(skills, SkillEntry{
					Name:        entry.Name,
					Description: desc,
					Path:        skillDir + "/" + entry.Name + "/SKILL.md",
				})
				continue
			}
			frontmatter := fm[1]
			name := entry.Name
			if nm := skillNameFieldRE.FindStringSubmatch(frontmatter); nm != nil {
				name = strings.TrimSpace(nm[1])
			}
			desc := entry.Name
			if dm := skillDescFieldRE.FindStringSubmatch(frontmatter); dm != nil {
				desc = strings.TrimSpace(dm[1])
			}
			skills = append(skills, SkillEntry{
				Name:        name,
				Description: desc,
				Path:        skillDir + "/" + entry.Name + "/SKILL.md",
			})
		}
	}
	return skills, nil
}

// BuildAgentPrompt assembles a composable coding-agent system prompt from ctx.
func BuildAgentPrompt(ctx PromptContext) string {
	var sections []string

	sections = append(sections, fmt.Sprintf(
		"You are %s, an AI coding agent with full access to the project at `%s`.",
		ctx.AgentName, ctx.ProjectRoot,
	))

	var toolLines []string
	for _, name := range ctx.Tools {
		desc, ok := promptToolDescriptions[name]
		if !ok {
			if s, hasSchema := canonicalToolSchemas[name]; hasSchema {
				desc = s.Description
				ok = true
			}
		}
		if ok {
			toolLines = append(toolLines, fmt.Sprintf("- **%s** — %s", name, desc))
		}
	}
	if len(toolLines) > 0 {
		sections = append(sections, "\n## Available Tools\n\n"+strings.Join(toolLines, "\n"))
	}

	sections = append(sections, `
## Coding Rules

1. **Always read before editing.** Use read_file to understand the current content before making changes with edit_file or write_file. Never guess file contents.
2. **Use edit_file for small changes.** When modifying a few lines in an existing file, use edit_file with precise search-and-replace. Use write_file only for new files or complete rewrites.
3. **Implement fully.** Do not stop partway through a task. Do not describe remaining work — just do it. Do not ask "would you like me to continue?" — always continue.
4. **Verify your changes.** After editing, use exec_command to run build checks or type-checks to catch errors immediately. Fix any errors before moving on.
5. **Search before inventing.** Use search_files and find_files to discover existing patterns, utilities, and conventions before writing new code. Reuse what exists.
6. **Keep changes minimal.** Fix what was asked. Do not refactor surrounding code, add comments to unchanged code, or "improve" things that weren't requested.

## Tool Argument Formatting

When passing file content to write_file or edit_file, use real newlines in the JSON string value — NOT literal \\n escape sequences. Your tool arguments are JSON-parsed, so a JSON string `+"`\"line1\\nline2\"`"+` produces actual newlines. Never double-escape.

For edit_file: each old_string must match **exactly once** in the file. If it matches 0 times, you have the wrong string. If it matches multiple times, include more surrounding context to make it unique.`)

	if ctx.ProjectDocs != "" {
		sections = append(sections, "\n## Project Guidelines\n\n"+ctx.ProjectDocs)
	}

	if len(ctx.DiscoveredSkills) > 0 {
		skillLines := make([]string, len(ctx.DiscoveredSkills))
		for i, s := range ctx.DiscoveredSkills {
			skillLines[i] = fmt.Sprintf("- **%s** — %s \u2192 `%s`", s.Name, s.Description, s.Path)
		}
		sections = append(sections, "\n## Available Skills\n\nThe project has detailed skill guides. Use `load_skill` to read them when relevant:\n"+strings.Join(skillLines, "\n"))
	}

	if len(ctx.Skills) > 0 {
		sections = append(sections, "\n## Reference\n\n"+strings.Join(ctx.Skills, "\n\n"))
	}

	for _, section := range ctx.CustomSections {
		sections = append(sections, "\n"+section)
	}

	return strings.Join(sections, "\n")
}
