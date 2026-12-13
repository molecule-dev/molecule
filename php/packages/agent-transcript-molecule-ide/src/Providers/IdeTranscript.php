<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\ChatTranscript;

final class IdeTranscript extends ChatTranscript
{
    public string $format {get => 'molecule-ide'; }

    public string $label {get => 'Molecule IDE'; }

    private function parse(string $text): ?\stdClass
    {
        $raw = json_decode($text);
        $conv = is_array($raw) ? (object) ['messages' => $raw] : $raw;
        if (! ($conv instanceof \stdClass) || ! is_array($conv->messages ?? null) || ! $conv->messages) {
            return null;
        }
        $recognized = property_exists($conv, 'projectId') || property_exists($conv, 'aiContext');
        foreach ($conv->messages as $m) {
            if (! is_object($m) || ! is_string($m->role ?? null)) {
                return null;
            }
            if (is_array($m->blocks ?? null)) {
                $recognized = true;
            }
            if (is_array($m->toolCalls ?? null)) {
                foreach ($m->toolCalls as $call) {
                    if (! empty($call->name) && isset($call->input)) {
                        $recognized = true;
                    }
                }
            }
        }

        return $recognized ? $conv : null;
    }

    /** @return list<array{path:string,kind:string,text:string,complete:bool}> */
    private static function writes(mixed $call): array
    {
        $in = $call->input ?? null;
        $path = $in->path ?? null;
        if (! is_string($path) || $path === '') {
            return [];
        }
        if (($call->name ?? null) === 'write_file' && is_string($in->content ?? null)) {
            $complete = ! preg_match('/^\[elided \d+ chars; the file is on disk\]$/D', $in->content);

            return [['path' => $path, 'kind' => 'create', 'text' => $complete ? $in->content : '', 'complete' => $complete]];
        }
        $out = [];
        if (($call->name ?? null) === 'edit_file') {
            $edits = is_array($in->replacements ?? null) ? $in->replacements : [$in];
            foreach ($edits as $edit) {
                if (is_string($edit->new_string ?? null)) {
                    $out[] = ['path' => $path, 'kind' => 'edit', 'text' => $edit->new_string, 'complete' => true];
                }
            }
        }

        return $out;
    }

    public function detect(array $input): bool
    {
        return $this->parse($input['text']) !== null;
    }

    public function read(array $input): array
    {
        $conv = $this->parse($input['text']) ?? throw new \RuntimeException('Not a Molecule IDE conversation: expected { messages: [...] } with tool calls.');
        $turns = [];
        $models = [];
        $current = null;
        foreach ($conv->messages as $m) {
            $text = is_string($m->content ?? null) ? trim($m->content) : '';
            if ($m->role === 'user') {
                if (! empty($m->hidden) || $text === '' || preg_match('/^\[(auto-continue|project-context)\]/', $text)) {
                    continue;
                }
                if ($current !== null) {
                    $turns[] = $current;
                }
                $current = null;
                $turn = ['role' => 'user', 'text' => $text, 'files' => []];
                if (property_exists($m, 'timestamp')) {
                    $turn['timestamp'] = $m->timestamp;
                }
                $turns[] = $turn;
            } elseif ($m->role === 'assistant') {
                if ($current === null) {
                    $current = ['role' => 'assistant', 'text' => '', 'files' => []];
                    if (property_exists($m, 'timestamp')) {
                        $current['timestamp'] = $m->timestamp;
                    }
                }
                if (is_string($m->model ?? null) && $m->model !== '') {
                    $current['model'] ??= $m->model;
                    $models[$m->model] = $m->model;
                }
                if ($text !== '') {
                    $current['text'] .= ($current['text'] === '' ? '' : "\n\n").$text;
                }
                if (is_array($m->toolCalls ?? null)) {
                    foreach ($m->toolCalls as $call) {
                        array_push($current['files'], ...self::writes($call));
                    }
                }
            }
        }
        if ($current !== null) {
            $turns[] = $current;
        }
        $session = ['format' => $this->format, 'harness' => $this->label, 'turns' => array_values(array_filter($turns, static fn ($t) => $t['role'] === 'user' || $t['text'] !== '' || $t['files']))];
        if (count($models) === 1) {
            $session['model'] = reset($models);
        }
        $at = $conv->createdAt ?? $conv->messages[0]->timestamp ?? null;
        if ($at !== null) {
            $session['startedAt'] = $at;
        }

        return $session;
    }
}
