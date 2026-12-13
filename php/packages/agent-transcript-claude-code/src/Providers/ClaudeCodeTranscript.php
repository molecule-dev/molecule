<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\ChatTranscript;

final class ClaudeCodeTranscript extends ChatTranscript
{
    public string $format {get => 'claude-code'; }

    public string $label {get => 'Claude Code'; }

    private const CONTROL = '/^\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|bash-input|bash-stdout|bash-stderr)>/';

    private const CALL = '/^([A-Z][A-Za-z]*)\((.*)\)\s*$/';

    private function jsonl(string $text): bool
    {
        $seen = 0;
        foreach (explode("\n", $text) as $line) {
            if (trim($line) === '') {
                continue;
            }
            $o = json_decode($line);
            if (! is_object($o)) {
                return false;
            }
            if (in_array($o->type ?? null, ['user', 'assistant'], true) && isset($o->message) && (! empty($o->sessionId) || ! empty($o->uuid))) {
                return true;
            }
            if (++$seen > 20) {
                return false;
            }
        }

        return false;
    }

    public function detect(array $input): bool
    {
        $text = $input['text'];

        return $this->jsonl($text) || preg_match('/^\s*[▐▛█▜▝▘▀▄▌ ]*Claude Code v\d/mu', mb_substr($text, 0, 600)) === 1 || (preg_match('/^(?:❯|>) \S/mu', $text) && preg_match('/^(?:●|⏺) \S/mu', $text));
    }

    /** @return list<array{path:string,kind:string,text:string,complete:bool}> */
    private static function writes(mixed $b): array
    {
        $in = $b->input ?? null;
        $path = is_string($in->file_path ?? null) ? $in->file_path : ($in->path ?? null);
        if (! is_string($path) || $path === '') {
            return [];
        }
        $name = $b->name ?? '';
        $values = match ($name) {
            'Write' => [$in->content ?? null],
            'Edit' => [$in->new_string ?? null],
            'MultiEdit' => is_array($in->edits ?? null) ? array_column($in->edits, 'new_string') : [],
            default => []
        };
        $out = [];
        foreach ($values as $text) {
            if (is_string($text)) {
                $out[] = ['path' => $path, 'kind' => $name === 'Write' ? 'create' : 'edit', 'text' => $text, 'complete' => true];
            }
        }

        return $out;
    }

    /** @return array<string,mixed> */
    private function log(string $text): array
    {
        $turns = [];
        $current = null;
        $models = [];
        $version = null;
        $start = null;
        foreach (explode("\n", $text) as $line) {
            $o = json_decode($line);
            if (! in_array($o->type ?? null, ['user', 'assistant'], true) || ! empty($o->isSidechain) || ! empty($o->isMeta)) {
                continue;
            }
            $version ??= $o->version ?? null;
            $start ??= $o->timestamp ?? null;
            $content = $o->message->content ?? [];
            $blocks = is_string($content) ? [(object) ['type' => 'text', 'text' => $content]] : $content;
            $user = $o->type === 'user';
            $parts = [];
            $files = [];
            foreach ($blocks as $block) {
                if (($block->type ?? null) === 'text' && is_string($block->text ?? null)) {
                    if ($user && ! preg_match(self::CONTROL, $block->text)) {
                        $parts[] = $block->text;
                    }
                    if (! $user && trim($block->text) !== '') {
                        $parts[] = trim($block->text);
                    }
                } elseif (($block->type ?? null) === 'tool_use') {
                    array_push($files, ...self::writes($block));
                }
            }
            $turn = ['role' => $o->type, 'text' => '', 'files' => []];
            if (isset($o->timestamp)) {
                $turn['timestamp'] = $o->timestamp;
            }
            if ($user) {
                if (! $parts) {
                    continue;
                }
                if ($current !== null) {
                    $turns[] = $current;
                }
                $current = null;
                $turn['text'] = trim(implode("\n\n", $parts));
                $turns[] = $turn;

                continue;
            }
            $current ??= $turn;
            $model = $o->message->model ?? '';
            if ($model !== '' && ! str_starts_with($model, '<')) {
                $current['model'] ??= $model;
                $models[$model] = $model;
            }
            if ($parts) {
                $current['text'] .= ($current['text'] === '' ? '' : "\n\n").implode("\n\n", $parts);
            }
            array_push($current['files'], ...$files);
        }
        if ($current !== null) {
            $turns[] = $current;
        }

        return ['turns' => $turns, 'startedAt' => $start, 'harnessVersion' => $version, 'model' => count($models) === 1 ? reset($models) : null];
    }

    /** @param list<string> $lines */
    private static function unwrap(array $lines): string
    {
        $paragraphs = [];
        $items = [];
        $list = false;
        foreach ([...$lines, ''] as $line) {
            $line = rtrim($line);
            $item = preg_match('/^(?:[-*•]|\d+\.) /u', $line) === 1;
            if ($list && preg_match('/^\s+\S/', $line) && $items) {
                $items[array_key_last($items)] .= ' '.trim($line);

                continue;
            }
            if ($line === '' || $list !== $item) {
                if ($items) {
                    $paragraphs[] = implode($list ? "\n" : ' ', $items);
                }
                $items = [];
                $list = $item;
            }
            if ($line !== '') {
                $items[] = trim($line);
            }
        }

        return implode("\n\n", $paragraphs);
    }

    /** @param list<string> $body
     * @return array<string,mixed>|null */
    private static function tool(string $name, string $path, array $body): ?array
    {
        if (! in_array($name, ['Write', 'Update', 'Edit', 'MultiEdit'], true)) {
            return null;
        }
        $kind = $name === 'Write' ? 'create' : 'edit';
        $lines = [];
        $complete = true;
        $keep = false;
        foreach ($body as $line) {
            if (preg_match('/…\s*\+?\d+ lines?|ctrl\+o to expand/u', $line)) {
                $complete = false;

                continue;
            }
            if (preg_match('/^\s*⎿/u', $line)) {
                continue;
            }
            if (preg_match('/^\s{2,}\d+ ?(.*)$/', $line, $m)) {
                $text = rtrim($m[1]);
                $keep = ! str_contains($text, 'No newline at end of file') && ($kind === 'create' || str_starts_with($text, '+'));
                if ($keep) {
                    $lines[] = $kind === 'create' ? $text : substr($text, 1);
                }
            } elseif ($keep && $lines && trim($line) !== '') {
                $lines[array_key_last($lines)] .= trim($line);
            }
        }

        return ['kind' => $kind, 'path' => trim($path), 'text' => implode("\n", $lines), 'complete' => $complete && count($lines) > 0];
    }

    /** @return array<string,mixed> */
    private function exported(string $text): array
    {
        $lines = self::lines($text);
        preg_match('/Claude Code v([\d.]+)/', implode("\n", array_slice($lines, 0, 8)), $v);
        $model = null;
        foreach (array_slice($lines, 0, 6) as $line) {
            $line = preg_replace('/^[\s▐▛█▜▝▘▀▄▌▗▖]+/u', '', $line) ?? $line;
            if (str_contains($line, ' · ') && ! str_contains($line, 'Claude Code v')) {
                $model = trim(explode(' · ', $line)[0]) ?: null;
                break;
            }
        }
        $blocks = [];
        $block = null;
        foreach ($lines as $line) {
            if (preg_match('/^(❯|>|●|⏺) ?(.*)$/u', $line, $m)) {
                if ($block !== null) {
                    $blocks[] = $block;
                }
                $block = [in_array($m[1], ['❯', '>'], true), $m[2], []];
            } elseif (str_starts_with($line, '✻ ')) {
                if ($block !== null) {
                    $blocks[] = $block;
                }
                $block = null;
            } elseif ($block !== null) {
                $block[2][] = $line;
            }
        }
        if ($block !== null) {
            $blocks[] = $block;
        }
        $turns = [];
        $cur = null;
        foreach ($blocks as [$user,$first,$body]) {
            $prose = [$first];
            foreach ($body as $line) {
                if ($user && trim($line) === '') {
                    break;
                }
                $prose[] = str_starts_with($line, '  ') ? substr($line, 2) : $line;
            }
            if ($user) {
                if ($cur !== null) {
                    $turns[] = $cur;
                }
                $cur = null;
                $turns[] = ['role' => 'user', 'text' => trim(str_replace("\n\n", ' ', self::unwrap($prose))), 'files' => []];

                continue;
            }
            $cur ??= ['role' => 'assistant', 'text' => '', 'files' => []];
            if ($model !== null) {
                $cur['model'] = $model;
            }
            if (preg_match(self::CALL, $first, $m)) {
                $file = self::tool($m[1], $m[2], $body);
                if ($file !== null) {
                    $cur['files'][] = $file;
                }
            } elseif (($paragraph = self::unwrap($prose)) !== '') {
                $cur['text'] .= ($cur['text'] === '' ? '' : "\n\n").$paragraph;
            }
        }
        if ($cur !== null) {
            $turns[] = $cur;
        }

        return ['turns' => $turns, 'model' => $model, 'harnessVersion' => $v[1] ?? null];
    }

    public function read(array $input): array
    {
        if (! $this->detect($input)) {
            $file = ($input['fileName'] ?? '') !== '' ? ' ('.$input['fileName'].')' : '';
            throw new \RuntimeException("Not a Claude Code transcript$file: expected a session .jsonl or a /export text.");
        }
        $session = $this->jsonl($input['text']) ? $this->log($input['text']) : $this->exported($input['text']);
        $session['turns'] = array_values(array_filter($session['turns'], static fn ($t) => $t['role'] === 'user' || $t['text'] !== '' || $t['files']));

        return array_filter($session, static fn ($v) => $v !== null) + ['format' => $this->format, 'harness' => $this->label];
    }
}
