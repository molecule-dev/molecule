<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\ChatTranscript;

final class PiTranscript extends ChatTranscript
{
    public string $format {get => 'pi'; }

    public string $label {get => 'Pi'; }

    public function detect(array $input): bool
    {
        $h = json_decode(explode("\n", $input['text'], 2)[0]);
        if (($h->type ?? null) !== 'session' || ! is_string($h->id ?? null) || ! is_string($h->cwd ?? null)) {
            return false;
        }

        return ! property_exists($h, 'version') || ((is_int($h->version) || is_float($h->version)) && $h->version >= 1 && $h->version <= 3);
    }

    /** @return list<array{path:string,kind:string,text:string,complete:bool}> */
    private static function writes(mixed $call): array
    {
        $a = $call->arguments ?? null;
        $path = $a->path ?? null;
        if (! is_string($path) || $path === '') {
            return [];
        }
        if (($call->name ?? null) === 'write' && is_string($a->content ?? null)) {
            return [['path' => $path, 'kind' => 'create', 'text' => $a->content, 'complete' => true]];
        }
        if (($call->name ?? null) !== 'edit') {
            return [];
        }
        $edits = $a->edits ?? [];
        if (is_string($edits)) {
            $edits = json_decode($edits);
            if (json_last_error() !== JSON_ERROR_NONE) {
                return [];
            }
        }
        if (! is_array($edits)) {
            $edits = [$edits];
        }
        if (is_string($a->oldText ?? null) && is_string($a->newText ?? null)) {
            $edits[] = $a;
        }
        $out = [];
        foreach ($edits as $edit) {
            if (is_string($edit->newText ?? null)) {
                $out[] = ['path' => $path, 'kind' => 'edit', 'text' => $edit->newText, 'complete' => true];
            }
        }

        return $out;
    }

    public function read(array $input): array
    {
        if (! $this->detect($input)) {
            $file = ($input['fileName'] ?? '') !== '' ? ' ('.$input['fileName'].')' : '';
            throw new \RuntimeException('Not a Pi transcript'.$file.': expected a Pi session .jsonl whose first line is {"type":"session",…}.');
        }
        $lines = explode("\n", $input['text']);
        $h = json_decode(array_shift($lines));
        $byId = [];
        $last = null;
        $ok = [];
        $messages = [];
        foreach ($lines as $line) {
            $r = json_decode($line);
            if (is_string($r->id ?? null)) {
                $byId[$r->id] = $r;
                $last = $r;
            }
            if (($r->type ?? null) === 'tool_execution_end' && ($r->isError ?? null) === false) {
                $ok[$r->toolCallId ?? ''] = true;
            }
            if (($r->type ?? null) === 'message_end' && isset($r->message)) {
                $messages[] = [$r->message, self::iso($r->message->timestamp ?? null)];
            }
        }
        if ($last !== null) {
            $messages = [];
            $seen = [];
            while ($last !== null && ! isset($seen[$last->id])) {
                $seen[$last->id] = true;
                if (($last->type ?? null) === 'message' && isset($last->message)) {
                    $messages[] = [$last->message, $last->timestamp ?? null];
                }
                $last = isset($last->parentId) ? ($byId[$last->parentId] ?? null) : null;
            }
            $messages = array_reverse($messages);
        }
        foreach ($messages as [$m]) {
            if (($m->role ?? null) === 'toolResult' && ($m->isError ?? null) !== true) {
                $ok[$m->toolCallId ?? ''] = true;
            }
        }
        $current = null;
        $turns = [];
        foreach ($messages as [$m,$time]) {
            $role = $m->role ?? '';
            if (! in_array($role, ['user', 'assistant'], true)) {
                continue;
            }
            $content = $m->content ?? [];
            $parts = [];
            $files = [];
            if (is_array($content)) {
                foreach ($content as $b) {
                    if (($b->type ?? null) === 'text' && is_string($b->text ?? null) && trim($b->text) !== '') {
                        $parts[] = trim($b->text);
                    }
                    if (($b->type ?? null) === 'toolCall' && isset($ok[$b->id ?? ''])) {
                        array_push($files, ...self::writes($b));
                    }
                }
            }
            $text = is_string($content) ? trim($content) : implode("\n\n", $parts);
            $turn = ['role' => $role, 'text' => $text, 'files' => []];
            if ($time !== null) {
                $turn['timestamp'] = $time;
            }
            if ($role === 'user') {
                if ($text === '') {
                    continue;
                }
                if ($current !== null) {
                    $turns[] = $current;
                }
                $current = null;
                $turns[] = $turn;
            } else {
                if ($current === null) {
                    $current = $turn;
                    if (isset($m->model)) {
                        $current['model'] = $m->model;
                    }
                } elseif ($text !== '') {
                    $current['text'] .= ($current['text'] === '' ? '' : "\n\n").$text;
                }
                array_push($current['files'], ...$files);
            }
        }
        if ($current !== null) {
            $turns[] = $current;
        }
        $session = ['format' => 'pi', 'harness' => 'Pi', 'turns' => array_values(array_filter($turns, static fn ($t) => $t['text'] !== '' || $t['files']))];
        if (isset($h->timestamp)) {
            $session['startedAt'] = $h->timestamp;
        }
        $models = array_unique(array_filter(array_column($session['turns'], 'model')));
        if (count($models) === 1) {
            $session['model'] = reset($models);
        }

        return $session;
    }
}
