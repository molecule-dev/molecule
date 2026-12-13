<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\ChatTranscript;

final class CodexTranscript extends ChatTranscript
{
    public string $format {get => 'codex'; }

    public string $label {get => 'Codex CLI'; }

    private static function kind(string $text): ?string
    {
        foreach (explode("\n", $text) as $first) {
            if (trim($first) === '') {
                continue;
            }
            if ((json_decode($first)->type ?? null) === 'session_meta') {
                return 'rollout';
            }
            if (preg_match('/^# Codex conversation\s*$/', $first) && preg_match('/^## (User|Assistant)\s*$/m', $text)) {
                return 'markdown';
            }
            break;
        }

        return null;
    }

    public function detect(array $input): bool
    {
        return self::kind($input['text']) !== null;
    }

    public function read(array $input): array
    {
        $text = $input['text'];
        $file = ($input['fileName'] ?? '') !== '' ? ' ('.$input['fileName'].')' : '';

        return ['format' => $this->format, 'harness' => $this->label] + match (self::kind($text)) {
            'rollout' => $this->rollout($text),
            'markdown' => $this->markdown($text),
            default => throw new \RuntimeException('Not a Codex CLI transcript'.$file.': expected a rollout .jsonl or a Markdown export.')
        };
    }

    /** @param list<string> $lines
     * @return list<array{path:string,kind:string,text:string,complete:bool}> */
    private static function writes(array $lines, bool $patch): array
    {
        $out = [];
        $path = null;
        $kind = 'edit';
        $body = [];
        $pattern = $patch ? '/^\*\*\* (Add|Update) File: (.+)$/' : '/^(Add|Update(?: \{[^}]*\})?): (.+)$/';
        foreach ([...$lines, null] as $line) {
            if ($line !== null && ! $patch && str_starts_with($line, '    ')) {
                $line = substr($line, 4);
            }
            $start = $line !== null && preg_match($pattern, $line, $m);
            $end = $line === null || ($patch ? str_starts_with($line, '***') && ! str_starts_with($line, '*** Move to:') : preg_match('/^(Delete(?: \{[^}]*\})?: |file changes: )/', $line));
            if ($start || $end) {
                if ($path !== null) {
                    $out[] = ['path' => $path, 'kind' => $kind, 'text' => $patch ? implode("\n", $body) : rtrim(implode("\n", $body)), 'complete' => true];
                }
                $body = [];
                $path = null;
                if ($start) {
                    $path = trim($m[2]);
                    $kind = $m[1] === 'Add' ? 'create' : 'edit';
                }
            } elseif ($path !== null) {
                if (! $patch && $kind === 'create') {
                    $body[] = rtrim($line);
                } elseif (str_starts_with($line, '+') && ($patch || ! str_starts_with($line, '+++'))) {
                    $body[] = $patch ? substr($line, 1) : rtrim(substr($line, 1));
                }
            }
        }

        return $out;
    }

    /** @return list<array{path:string,kind:string,text:string,complete:bool}> */
    private static function patches(string $input): array
    {
        $out = [];
        $pieces = [];
        preg_match_all('/"(?:[^"\\\\]|\\\\.)*"/', $input, $matches);
        foreach ($matches[0] as $quoted) {
            $value = json_decode($quoted);
            if (is_string($value) && str_contains($value, '*** Begin Patch') && str_contains($value, '*** End Patch')) {
                $pieces[] = $value;
            }
        }
        foreach ($pieces ?: [$input] as $text) {
            preg_match_all('/\*\*\* Begin Patch.*?\*\*\* End Patch/s', $text, $patches);
            foreach ($patches[0] as $block) {
                array_push($out, ...self::writes(explode("\n", $block), true));
            }
        }

        return $out;
    }

    /** @return array<string,mixed> */
    private function rollout(string $text): array
    {
        $turns = [];
        $current = null;
        $model = null;
        $models = [];
        $version = null;
        $at = null;
        foreach (explode("\n", $text) as $line) {
            $row = json_decode($line);
            $type = $row->type ?? null;
            $p = $row->payload ?? null;
            if ($type === 'session_meta') {
                $version = $p->cli_version ?? null;
                $at = $p->timestamp ?? $row->timestamp ?? null;

                continue;
            }
            if ($type === 'turn_context' && is_string($p->model ?? null) && $p->model !== '') {
                $model = $p->model;
                $models[$model] = $model;

                continue;
            }
            if ($type !== 'response_item') {
                continue;
            }
            $files = [];
            $parts = [];
            if (($p->type ?? null) === 'message') {
                $user = ($p->role ?? null) === 'user';
                if (! $user && ($p->role ?? null) !== 'assistant') {
                    continue;
                }
                foreach ($p->content ?? [] as $item) {
                    $value = $item->text ?? null;
                    if (! is_string($value) || $value === '' || ($item->type ?? null) !== ($user ? 'input_text' : 'output_text')) {
                        continue;
                    }
                    if ($user ? preg_match('~^\s*<([a-z_][a-z0-9_]*)\b[^>]*>.*</\1>\s*$~is', $value) : trim($value) === '') {
                        continue;
                    }
                    $parts[] = trim($value);
                }
                if (! $parts) {
                    continue;
                }
                if ($user) {
                    if ($current !== null) {
                        $turns[] = $current;
                    }
                    $current = null;
                    $turn = ['role' => 'user', 'files' => [], 'text' => implode("\n\n", $parts)];
                    if (isset($row->timestamp)) {
                        $turn['timestamp'] = $row->timestamp;
                    }
                    $turns[] = $turn;

                    continue;
                }
            } elseif (str_ends_with($p->type ?? '', 'call')) {
                $files = self::patches($p->input ?? $p->arguments ?? '');
                if (! $files) {
                    continue;
                }
            } else {
                continue;
            }
            $current ??= array_filter(['role' => 'assistant', 'text' => '', 'files' => [], 'model' => $model, 'timestamp' => $row->timestamp ?? null], static fn ($x) => $x !== null);
            if ($parts) {
                $current['text'] .= ($current['text'] !== '' ? "\n\n" : '').implode("\n\n", $parts);
            }
            array_push($current['files'], ...$files);
        }
        if ($current !== null) {
            $turns[] = $current;
        }

        return array_filter(['turns' => $turns, 'harnessVersion' => $version, 'startedAt' => $at, 'model' => count($models) === 1 ? reset($models) : null], static fn ($v) => $v !== null);
    }

    /** @return array<string,mixed> */
    private function markdown(string $text): array
    {
        $sections = [];
        $role = null;
        $body = [];
        foreach (self::lines($text) as $line) {
            if (preg_match('/^## (User|Assistant|Activity)\s*$/', $line, $m)) {
                if ($role !== null) {
                    $sections[] = [$role, $body];
                }
                $role = $m[1];
                $body = [];
            } else {
                $body[] = $line;
            }
        }
        $sections[] = [$role, $body];
        $turns = [];
        $current = null;
        foreach ($sections as [$speaker,$lines]) {
            $content = trim(implode("\n", $lines));
            if ($speaker === 'User') {
                if ($current !== null) {
                    $turns[] = $current;
                }
                $current = null;
                if ($content !== '') {
                    $turns[] = ['role' => 'user', 'text' => $content, 'files' => []];
                }

                continue;
            }
            $files = $speaker === 'Activity' ? self::writes($lines, false) : [];
            if (! $files && ($speaker !== 'Assistant' || $content === '')) {
                continue;
            }
            $current ??= ['role' => 'assistant', 'text' => '', 'files' => []];
            if ($speaker === 'Assistant') {
                $current['text'] .= ($current['text'] !== '' ? "\n\n" : '').$content;
            }
            array_push($current['files'], ...$files);
        }
        if ($current !== null) {
            $turns[] = $current;
        }

        return ['turns' => $turns];
    }
}
