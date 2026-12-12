<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\ChatTranscript;

final class GeminiTranscript extends ChatTranscript
{
    public string $format {get => 'gemini-cli'; }

    public string $label {get => 'Gemini CLI'; }

    private static function header(mixed $v): bool
    {
        return is_string($v->sessionId ?? null) && is_string($v->projectHash ?? null);
    }

    /** @return array{bool,array<mixed>,?string}|null */
    private static function parse(string $text): ?array
    {
        $text = trim($text);
        $v = json_decode($text);
        if (json_last_error() === JSON_ERROR_NONE) {
            $history = is_array($v) ? $v : ($v->history ?? null);
            if (is_array($history) && array_all($history, static fn ($c) => in_array($c->role ?? null, ['user', 'model'], true) && is_array($c->parts ?? null)) && array_any($history, static fn ($c) => $c->role === 'model')) {
                return [true, $history, null];
            }
            if (self::header($v) && is_array($v->messages ?? null)) {
                return [false, $v->messages, is_string($v->startTime ?? null) ? $v->startTime : null];
            }

            return null;
        }
        $lines = explode("\n", $text);
        if (! self::header(json_decode($lines[0]))) {
            return null;
        }
        $messages = [];
        $start = null;
        foreach ($lines as $line) {
            $r = json_decode($line);
            if (! is_object($r)) {
                continue;
            }
            if (is_string($r->{'$rewindTo'} ?? null)) {
                $idx = array_search(':'.$r->{'$rewindTo'}, array_keys($messages), true);
                $messages = $idx === false ? [] : array_slice($messages, 0, $idx, true);
            } elseif (is_string($r->id ?? null)) {
                $messages[':'.$r->id] = $r;
            } else {
                $set = is_object($r->{'$set'} ?? null);
                $record = $set ? $r->{'$set'} : $r;
                if (! $set && ! self::header($record)) {
                    continue;
                }
                if (property_exists($record, 'startTime')) {
                    $start = is_string($record->startTime) ? $record->startTime : null;
                }
                if (is_array($record->messages ?? null)) {
                    if ($set) {
                        $messages = [];
                    }
                    foreach ($record->messages as $m) {
                        if (is_string($m->id ?? null)) {
                            $messages[':'.$m->id] = $m;
                        }
                    }
                }
            }
        }

        return [false, array_values($messages), $start];
    }

    public function detect(array $input): bool
    {
        return self::parse($input['text']) !== null;
    }

    public function read(array $input): array
    {
        $file = ($input['fileName'] ?? '') !== '' ? ' ('.$input['fileName'].')' : '';
        [$history,$messages,$start] = self::parse($input['text']) ?? throw new \RuntimeException("Not a Gemini CLI transcript$file: expected a session .jsonl/.json or a /chat save checkpoint.");
        $turns = [];
        $current = null;
        $skip = false;
        foreach ($messages as $m) {
            $role = $history ? $m->role : ($m->type ?? null);
            if (! in_array($role, ['user', $history ? 'model' : 'gemini'], true)) {
                continue;
            }
            $content = $history ? $m->parts : ($m->displayContent ?? $m->content ?? '');
            $text = '';
            $calls = [];
            foreach (is_array($content) ? $content : [$content] as $part) {
                if (is_string($part)) {
                    $text .= $part;
                } elseif (is_string($part->text ?? null) && ($part->thought ?? null) !== true) {
                    $text .= $part->text;
                }
                if ($history && isset($part->functionCall)) {
                    $calls[] = $part->functionCall;
                }
            }
            if (! $history && is_array($m->toolCalls ?? null)) {
                foreach ($m->toolCalls as $call) {
                    if (($call->status ?? null) === 'success') {
                        $calls[] = $call;
                    }
                }
            }
            $text = trim($text);
            $turn = ['role' => $role === 'user' ? 'user' : 'assistant', 'text' => '', 'files' => []];
            if (! $history && is_string($m->timestamp ?? null)) {
                $turn['timestamp'] = $m->timestamp;
            }
            if ($role === 'user') {
                $skip = false;
                if ($text === '') {
                    continue;
                }
                if (preg_match('~^(/|\?|<session_context>|<hook_context>)~', $text)) {
                    $skip = $history;

                    continue;
                }
                if ($current !== null) {
                    $turns[] = $current;
                }
                $current = null;
                $turn['text'] = $text;
                $turns[] = $turn;

                continue;
            }
            if ($skip && ! $calls) {
                $skip = false;

                continue;
            }
            $skip = false;
            $current ??= $turn;
            if (! $history && empty($current['model']) && is_string($m->model ?? null)) {
                $current['model'] = $m->model;
            }
            if ($text !== '') {
                $current['text'] .= ($current['text'] === '' ? '' : "\n\n").$text;
            }
            foreach ($calls as $call) {
                $args = $call->args ?? null;
                $path = $args->file_path ?? null;
                if (! is_string($path) || $path === '') {
                    continue;
                }
                $value = match ($call->name ?? null) {
                    'write_file' => $args->content ?? null,'replace' => $args->new_string ?? null,default => null
                };
                if (is_string($value)) {
                    $current['files'][] = ['path' => $path, 'kind' => $call->name === 'replace' ? 'edit' : 'create', 'text' => $value, 'complete' => true];
                }
            }
        }
        if ($current !== null) {
            $turns[] = $current;
        }
        $session = ['format' => $this->format, 'harness' => $this->label, 'turns' => $turns];
        if ($start !== null) {
            $session['startedAt'] = $start;
        }
        $models = array_unique(array_filter(array_column($turns, 'model')));
        if (count($models) === 1) {
            $session['model'] = reset($models);
        }

        return $session;
    }
}
