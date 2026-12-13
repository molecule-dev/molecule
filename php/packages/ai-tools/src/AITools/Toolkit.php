<?php

declare(strict_types=1);

namespace Molecule\AITools;

use Throwable;

final class Toolkit
{
    /** @var list<string> */
    public const array DEFAULT_SEARCH_EXCLUDED_DIRS = ['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', '.svelte-kit', 'vendor', 'coverage'];

    /**
     * @param  array<string,mixed>  $options
     * @return list<array<string,mixed>>
     */
    public static function buildTools(ExecutionBackend $backend, array $options = []): array
    {
        $pathGuards = (bool) ($options['pathGuards'] ?? true);
        $redact = (bool) ($options['redactSecrets'] ?? true);
        $blockCommand = $options['blockCommand'] ?? null;
        $excluded = $options['searchExcludedDirs'] ?? self::DEFAULT_SEARCH_EXCLUDED_DIRS;
        $root = $backend->projectRoot();
        $resolve = static fn (string $path): string => Utilities::resolveSafePath($root, $path, $pathGuards);
        $filterOutput = static fn (string $text, bool $code = false): string => $redact
            ? ($code ? Utilities::redactSecretsInCode($text) : Utilities::redactSecrets($text))
            : $text;

        $all = [
            [
                'name' => 'list_files',
                'description' => 'List files and directories under a project path.',
                'parameters' => ['type' => 'object', 'properties' => ['path' => ['type' => 'string']], 'required' => []],
                'execute' => static function (array $input) use ($backend, $resolve): array {
                    $dir = $resolve((string) ($input['path'] ?? '.'));

                    return ['entries' => $backend->readDir($dir)];
                },
            ],
            [
                'name' => 'read_file',
                'description' => 'Read a file or batch of files from the project.',
                'parameters' => ['type' => 'object', 'properties' => ['path' => ['type' => 'string'], 'paths' => ['type' => 'array']], 'required' => []],
                'execute' => static function (array $input) use ($backend, $resolve, $filterOutput): array {
                    if (is_array($input['paths'] ?? null)) {
                        $files = [];
                        foreach (array_slice($input['paths'], 0, 25) as $p) {
                            try {
                                $full = $resolve((string) $p);
                                $isEnv = str_ends_with(basename($full), '.env') || str_starts_with(basename($full), '.env.');
                                $files[] = ['path' => (string) $p, 'content' => $filterOutput($backend->readFile($full), ! $isEnv)];
                            } catch (Throwable $e) {
                                $files[] = ['path' => (string) $p, 'error' => $e->getMessage()];
                            }
                        }

                        return ['files' => $files];
                    }
                    $path = (string) ($input['path'] ?? '');
                    if ($path === '') {
                        throw new ToolInputError('read_file requires "path" or "paths".');
                    }
                    $full = $resolve($path);
                    $isEnv = str_ends_with(basename($full), '.env') || str_starts_with(basename($full), '.env.');
                    $content = $filterOutput($backend->readFile($full), ! $isEnv);

                    return ['path' => $path, 'content' => $content, 'totalLines' => $content === '' ? 0 : substr_count($content, "\n") + 1];
                },
            ],
            [
                'name' => 'write_file',
                'description' => 'Create or overwrite a file in the project.',
                'parameters' => ['type' => 'object', 'properties' => ['path' => ['type' => 'string'], 'content' => ['type' => 'string']], 'required' => ['path', 'content']],
                'execute' => static function (array $input) use ($backend, $resolve): array {
                    $path = (string) $input['path'];
                    $content = (string) $input['content'];
                    $full = $resolve($path);
                    $previous = '';
                    try {
                        $previous = $backend->readFile($full);
                    } catch (Throwable) {
                    }
                    if (empty($input['allowRedactionMask']) && ($mask = Utilities::addedRedactionMask($content, $previous)) !== null) {
                        return ['error' => "Refusing to write redaction placeholder {$mask}."];
                    }
                    $backend->writeFile($full, $content);
                    $diff = LineDiff::diffLineCount($previous === '' ? [] : explode("\n", $previous), $content === '' ? [] : explode("\n", $content));

                    return [
                        'ok' => true,
                        'path' => $path,
                        'totalLines' => $content === '' ? 0 : substr_count($content, "\n") + 1,
                        'linesAdded' => $diff['added'],
                        'linesRemoved' => $diff['removed'],
                    ];
                },
            ],
            [
                'name' => 'edit_file',
                'description' => 'Apply search-and-replace edits to a file.',
                'parameters' => ['type' => 'object', 'properties' => ['path' => ['type' => 'string'], 'old_string' => ['type' => 'string'], 'new_string' => ['type' => 'string'], 'replacements' => ['type' => 'array']], 'required' => ['path']],
                'execute' => static function (array $input) use ($backend, $resolve): array {
                    $path = (string) $input['path'];
                    $full = $resolve($path);
                    $original = $backend->readFile($full);
                    $replacements = is_array($input['replacements'] ?? null)
                        ? $input['replacements']
                        : [['old_string' => (string) ($input['old_string'] ?? ''), 'new_string' => (string) ($input['new_string'] ?? '')]];
                    $updated = $original;
                    $applied = 0;
                    foreach ($replacements as $rep) {
                        $old = (string) ($rep['old_string'] ?? '');
                        $new = (string) ($rep['new_string'] ?? '');
                        if ($old === '') {
                            return ['error' => 'old_string must not be empty.'];
                        }
                        if (empty($input['allowRedactionMask']) && ($mask = Utilities::addedRedactionMask($new, $old)) !== null) {
                            return ['error' => "Refusing to write redaction placeholder {$mask}."];
                        }
                        $count = substr_count($updated, $old);
                        if ($count === 0) {
                            return ['error' => 'old_string not found in file.'];
                        }
                        if ($count > 1) {
                            return ['error' => 'old_string matched multiple times; include more context.'];
                        }
                        $pos = strpos($updated, $old);
                        if ($pos !== false) {
                            $updated = substr_replace($updated, $new, $pos, strlen($old));
                            $applied++;
                        }
                    }
                    $backend->writeFile($full, $updated);
                    $diff = LineDiff::diffLineCount(explode("\n", $original), explode("\n", $updated));

                    return [
                        'ok' => true,
                        'path' => $path,
                        'replacementsApplied' => $applied,
                        'totalLines' => substr_count($updated, "\n") + 1,
                        'linesAdded' => $diff['added'],
                        'linesRemoved' => $diff['removed'],
                    ];
                },
            ],
            [
                'name' => 'delete_file',
                'description' => 'Delete a file in the project.',
                'parameters' => ['type' => 'object', 'properties' => ['path' => ['type' => 'string']], 'required' => ['path']],
                'execute' => static function (array $input) use ($backend, $resolve): array {
                    $full = $resolve((string) $input['path']);
                    $backend->deleteFile($full);

                    return ['ok' => true, 'path' => (string) $input['path']];
                },
            ],
            [
                'name' => 'create_directory',
                'description' => 'Create a directory in the project.',
                'parameters' => ['type' => 'object', 'properties' => ['path' => ['type' => 'string']], 'required' => ['path']],
                'execute' => static function (array $input) use ($resolve): array {
                    $full = $resolve((string) $input['path']);
                    if (! is_dir($full)) {
                        mkdir($full, 0777, true);
                    }

                    return ['ok' => true, 'path' => (string) $input['path']];
                },
            ],
            [
                'name' => 'rename_file',
                'description' => 'Rename or move a file or directory.',
                'parameters' => ['type' => 'object', 'properties' => ['old_path' => ['type' => 'string'], 'new_path' => ['type' => 'string']], 'required' => ['old_path', 'new_path']],
                'execute' => static function (array $input) use ($resolve): array {
                    $from = $resolve((string) $input['old_path']);
                    $to = $resolve((string) $input['new_path']);
                    $dir = dirname($to);
                    if (! is_dir($dir)) {
                        mkdir($dir, 0777, true);
                    }
                    rename($from, $to);

                    return ['ok' => true, 'old_path' => (string) $input['old_path'], 'new_path' => (string) $input['new_path']];
                },
            ],
            [
                'name' => 'search_files',
                'description' => 'Search for a pattern across project files.',
                'parameters' => ['type' => 'object', 'properties' => ['pattern' => ['type' => 'string'], 'path' => ['type' => 'string']], 'required' => ['pattern']],
                'execute' => static function (array $input) use ($backend, $resolve, $excluded, $filterOutput, $root): array {
                    $dir = $resolve((string) ($input['path'] ?? '.'));
                    $pattern = (string) $input['pattern'];
                    $matches = [];
                    self::walkFiles($backend, $dir, $excluded, static function (string $file) use ($backend, $pattern, &$matches, $root, $filterOutput): void {
                        try {
                            $lines = explode("\n", $backend->readFile($file));
                        } catch (Throwable) {
                            return;
                        }
                        foreach ($lines as $i => $line) {
                            if (str_contains($line, $pattern) || (@preg_match('/'.$pattern.'/', $line) === 1)) {
                                $matches[] = ['file' => ltrim(substr($file, strlen($root)), '/'), 'line' => $i + 1, 'text' => $filterOutput($line, true)];
                            }
                        }
                    });

                    return ['matches' => $matches];
                },
            ],
            [
                'name' => 'find_files',
                'description' => 'Find files matching a glob pattern.',
                'parameters' => ['type' => 'object', 'properties' => ['pattern' => ['type' => 'string'], 'path' => ['type' => 'string']], 'required' => ['pattern']],
                'execute' => static function (array $input) use ($backend, $resolve, $excluded, $root): array {
                    $dir = $resolve((string) ($input['path'] ?? '.'));
                    $pattern = (string) $input['pattern'];
                    $found = [];
                    self::walkFiles($backend, $dir, $excluded, static function (string $file) use ($pattern, &$found, $root): void {
                        $rel = ltrim(substr($file, strlen($root)), '/');
                        $target = str_contains($pattern, '/') ? $rel : basename($file);
                        if (fnmatch($pattern, $target)) {
                            $found[] = $rel;
                        }
                    });

                    return ['files' => $found];
                },
            ],
            [
                'name' => 'exec_command',
                'description' => 'Execute a shell command on the backend.',
                'parameters' => ['type' => 'object', 'properties' => ['command' => ['type' => 'string'], 'cwd' => ['type' => 'string'], 'timeout' => ['type' => 'number']], 'required' => ['command']],
                'execute' => static function (array $input) use ($backend, $resolve, $blockCommand, $filterOutput): array {
                    $command = (string) $input['command'];
                    if (is_callable($blockCommand) && ($reason = $blockCommand($command)) !== null) {
                        return ['error' => (string) $reason];
                    }
                    $opts = [];
                    if (isset($input['cwd']) && is_string($input['cwd']) && $input['cwd'] !== '') {
                        $opts['cwd'] = $resolve($input['cwd']);
                    }
                    if (isset($input['timeout']) && is_numeric($input['timeout'])) {
                        $opts['timeout'] = (int) $input['timeout'];
                    }
                    $result = $backend->run($command, $opts);

                    return [
                        'stdout' => $filterOutput(Utilities::stripControlChars($result['stdout'])),
                        'stderr' => $filterOutput(Utilities::stripControlChars($result['stderr'])),
                        'exitCode' => $result['exitCode'],
                    ];
                },
            ],
            [
                'name' => 'save_plan',
                'description' => 'Save an implementation plan as markdown.',
                'parameters' => ['type' => 'object', 'properties' => ['content' => ['type' => 'string'], 'name' => ['type' => 'string']], 'required' => ['content']],
                'execute' => static function (array $input) use ($backend, $resolve): array {
                    $name = preg_replace('/[^a-zA-Z0-9_-]/', '-', (string) ($input['name'] ?? 'plan')) ?: 'plan';
                    $rel = '.molecule/plans/'.$name.'.md';
                    $backend->writeFile($resolve($rel), (string) $input['content']);

                    return ['ok' => true, 'path' => $rel];
                },
            ],
            [
                'name' => 'load_skill',
                'description' => 'Load a skill guide by name.',
                'parameters' => ['type' => 'object', 'properties' => ['name' => ['type' => 'string']], 'required' => ['name']],
                'execute' => static function (array $input) use ($backend, $resolve): array {
                    $name = (string) $input['name'];
                    foreach (SystemPrompt::discoverSkills($backend) as $skill) {
                        if ($skill['name'] === $name) {
                            return ['name' => $skill['name'], 'path' => $skill['path'], 'content' => $backend->readFile($resolve($skill['path']))];
                        }
                    }

                    return ['error' => "Skill \"{$name}\" not found."];
                },
            ],
        ];

        $include = is_array($options['include'] ?? null) ? array_fill_keys($options['include'], true) : null;
        $exclude = is_array($options['exclude'] ?? null) ? array_fill_keys($options['exclude'], true) : [];
        $out = [];
        foreach ($all as $tool) {
            if ($include !== null && ! isset($include[$tool['name']])) {
                continue;
            }
            if (isset($exclude[$tool['name']])) {
                continue;
            }
            $out[] = InputNormalizer::guardAITool($tool);
        }

        return $out;
    }

    /**
     * @param  list<string>  $excluded
     * @param  callable(string):void  $visit
     */
    private static function walkFiles(ExecutionBackend $backend, string $dir, array $excluded, callable $visit): void
    {
        try {
            $entries = $backend->readDir($dir);
        } catch (Throwable) {
            return;
        }
        foreach ($entries as $entry) {
            if ($entry['type'] === 'directory') {
                if (in_array($entry['name'], $excluded, true)) {
                    continue;
                }
                self::walkFiles($backend, $dir.'/'.$entry['name'], $excluded, $visit);
            } else {
                $visit($dir.'/'.$entry['name']);
            }
        }
    }
}
