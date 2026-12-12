<?php

declare(strict_types=1);

namespace Molecule\AITools;

use Throwable;

final class SystemPrompt
{
    /** @var array<string,string> */
    private const array TOOL_DESCRIPTIONS = [
        'list_files' => 'Browse the file tree',
        'read_file' => 'Read any source file',
        'write_file' => 'Create or overwrite files (full content)',
        'edit_file' => 'Make targeted search-and-replace edits (preferred for small changes)',
        'search_files' => 'Search for text patterns across files (grep)',
        'find_files' => 'Find files by name/glob pattern recursively (a pattern with "/" matches the path)',
        'create_directory' => 'Create directories (with parents)',
        'rename_file' => 'Rename or move files and directories',
        'delete_file' => 'Remove files',
        'exec_command' => 'Run shell commands (build checks, npm, verification)',
        'save_plan' => 'Save an implementation plan as markdown',
        'load_skill' => 'Load a skill guide for detailed reference on a topic',
    ];

    /** @return list<array{name:string,description:string,path:string}> */
    public static function discoverSkills(ExecutionBackend $backend): array
    {
        $root = $backend->projectRoot();
        $skills = [];
        foreach (['.agents/skills', '.claude/skills'] as $skillDir) {
            $dirPath = $root.'/'.$skillDir;
            try {
                $entries = $backend->readDir($dirPath);
            } catch (Throwable) {
                continue;
            }
            foreach ($entries as $entry) {
                if ($entry['type'] !== 'directory') {
                    continue;
                }
                $skillMdPath = $dirPath.'/'.$entry['name'].'/SKILL.md';
                try {
                    $content = $backend->readFile($skillMdPath);
                } catch (Throwable) {
                    continue;
                }
                if (preg_match('/^---\n([\s\S]*?)\n---/', $content, $fm) !== 1) {
                    $heading = preg_match('/^#\s+(.+)/m', $content, $hm) === 1 ? trim($hm[1]) : $entry['name'];
                    $skills[] = ['name' => $entry['name'], 'description' => $heading, 'path' => $skillDir.'/'.$entry['name'].'/SKILL.md'];

                    continue;
                }
                $name = preg_match('/^name:\s*(.+)$/m', $fm[1], $nm) === 1 ? trim($nm[1]) : $entry['name'];
                $desc = preg_match('/^description:\s*(.+)$/m', $fm[1], $dm) === 1 ? trim($dm[1]) : $entry['name'];
                $skills[] = ['name' => $name, 'description' => $desc, 'path' => $skillDir.'/'.$entry['name'].'/SKILL.md'];
            }
        }

        return $skills;
    }

    /** @param array<string,mixed> $ctx */
    public static function buildAgentPrompt(array $ctx): string
    {
        $sections = [
            'You are '.$ctx['agentName'].', an AI coding agent with full access to the project at `'.$ctx['projectRoot'].'`.',
        ];
        $toolLines = [];
        foreach ($ctx['tools'] ?? [] as $name) {
            if (isset(self::TOOL_DESCRIPTIONS[$name])) {
                $toolLines[] = '- **'.$name.'** — '.self::TOOL_DESCRIPTIONS[$name];
            }
        }
        if ($toolLines !== []) {
            $sections[] = "\n## Available Tools\n\n".implode("\n", $toolLines);
        }
        $sections[] = <<<'MD'

## Coding Rules

1. **Always read before editing.** Use read_file to understand the current content before making changes with edit_file or write_file. Never guess file contents.
2. **Use edit_file for small changes.** When modifying a few lines in an existing file, use edit_file with precise search-and-replace. Use write_file only for new files or complete rewrites.
3. **Implement fully.** Do not stop partway through a task. Do not describe remaining work — just do it. Do not ask "would you like me to continue?" — always continue.
4. **Verify your changes.** After editing, use exec_command to run build checks or type-checks to catch errors immediately. Fix any errors before moving on.
5. **Search before inventing.** Use search_files and find_files to discover existing patterns, utilities, and conventions before writing new code. Reuse what exists.
6. **Keep changes minimal.** Fix what was asked. Do not refactor surrounding code, add comments to unchanged code, or "improve" things that weren't requested.

## Tool Argument Formatting

When passing file content to write_file or edit_file, use real newlines in the JSON string value — NOT literal \\n escape sequences. Your tool arguments are JSON-parsed, so a JSON string `"line1\nline2"` produces actual newlines. Never double-escape.

For edit_file: each old_string must match **exactly once** in the file. If it matches 0 times, you have the wrong string. If it matches multiple times, include more surrounding context to make it unique.
MD;
        if (! empty($ctx['projectDocs'])) {
            $sections[] = "\n## Project Guidelines\n\n".$ctx['projectDocs'];
        }
        if (! empty($ctx['discoveredSkills'])) {
            $skillLines = array_map(
                static fn (array $s): string => '- **'.$s['name'].'** — '.$s['description']." \u{2192} `".$s['path'].'`',
                $ctx['discoveredSkills'],
            );
            $sections[] = "\n## Available Skills\n\nThe project has detailed skill guides. Use `load_skill` to read them when relevant:\n".implode("\n", $skillLines);
        }
        if (! empty($ctx['skills'])) {
            $sections[] = "\n## Reference\n\n".implode("\n\n", $ctx['skills']);
        }
        foreach ($ctx['customSections'] ?? [] as $section) {
            $sections[] = "\n".$section;
        }

        return implode("\n", $sections);
    }
}
