<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\ChatTranscript;

final class ClineTranscript extends ChatTranscript
{
    public string $format {get => 'cline'; }

    public string $label {get => 'Cline / Roo Code'; }

    public function detect(array $input): bool
    {
        $messages = json_decode($input['text']);
        if (! is_array($messages)) {
            return false;
        }
        $recognized = false;
        foreach ($messages as $m) {
            if (self::iso($m->ts ?? null) === null || ! in_array($m->type ?? null, ['ask', 'say'], true)) {
                return false;
            }
            if (in_array($m->say ?? null, ['task', 'text', 'user_feedback'], true)) {
                $recognized = true;
            }
        }

        return $recognized;
    }

    /** @return list<array{path:string,kind:string,text:string,complete:bool}> */
    private static function writes(string $text): array
    {
        $t = json_decode($text);
        $path = $t->path ?? null;
        $tool = $t->tool ?? null;
        if (! is_string($path) || $path === '' || ! in_array($tool, ['newFileCreated', 'editedExistingFile', 'appliedDiff'], true)) {
            return [];
        }
        $out = [];
        $lines = self::lines(is_string($t->diff ?? null) ? $t->diff : '');
        $create = is_string($t->content ?? null);
        $file = static fn (bool $new, string $body): array => ['path' => $path, 'kind' => $new ? 'create' : 'edit', 'text' => $body, 'complete' => true];
        if ($tool === 'newFileCreated' && $create) {
            return [$file(true, $t->content)];
        }
        $marker = '/^(?:-{7,}|<{7}) SEARCH$/';
        if (array_any($lines, static fn ($l) => preg_match($marker, trim($l)) === 1)) {
            $mode = null;
            $search = [];
            $replacement = [];
            foreach ($lines as $line) {
                $key = trim($line);
                if (preg_match($marker, $key)) {
                    $mode = 'search';
                    $search = [];
                    $replacement = [];
                } elseif ($mode === 'search' && $key === '=======') {
                    $mode = 'replace';
                } elseif ($mode === 'replace' && preg_match('/^(?:\+{7,}|>{7}) REPLACE$/', $key)) {
                    $out[] = $file(trim(implode('', $search)) === '', implode("\n", $replacement));
                    $mode = null;
                } elseif ($mode === 'search' && ! preg_match('/^(:start_line:\d+|-{7})$/', $key)) {
                    $search[] = $line;
                } elseif ($mode === 'replace') {
                    $replacement[] = $line;
                }
            }
        } elseif (array_any($lines, static fn ($l) => str_starts_with($l, '*** Begin Patch'))) {
            $add = null;
            $body = [];
            foreach ([...$lines, '*** End Patch'] as $line) {
                if (str_starts_with($line, '*** ')) {
                    if ($add !== null) {
                        $out[] = $file($add, implode("\n", $body));
                    }
                    $body = [];
                    $add = match (true) {
                        str_starts_with($line, '*** Add File: ') => true,str_starts_with($line, '*** Update File: ') => false,default => null
                    };
                } elseif ($add !== null && str_starts_with($line, '+')) {
                    $body[] = substr($line, 1);
                }
            }
        }
        if ($out) {
            return $out;
        }

        return $create ? [$file(true, $t->content)] : [['path' => $path, 'kind' => 'edit', 'text' => '', 'complete' => false]];
    }

    public function read(array $input): array
    {
        if (! $this->detect($input)) {
            $file = ($input['fileName'] ?? '') !== '' ? ' ('.$input['fileName'].')' : '';
            throw new \RuntimeException("Not a Cline / Roo Code transcript$file: expected a task's ui_messages.json.");
        }
        $messages = json_decode($input['text']);
        $cline = array_any($messages, static fn ($m) => ($m->say ?? null) === 'task');
        $task = false;
        $seen = [];
        $turns = [];
        $current = null;
        foreach ($messages as $m) {
            if ($m->partial ?? false) {
                continue;
            }
            $text = $m->text ?? '';
            $say = $m->say ?? '';
            $ask = $m->ask ?? '';
            $files = [];
            if ($m->type === 'say' && ($say === 'task' || $say === 'user_feedback' || ($say === 'text' && ! $cline && ! $task))) {
                if ($say !== 'user_feedback') {
                    $task = true;
                }
                if (trim($text) === '') {
                    continue;
                }
                if ($current !== null) {
                    $turns[] = $current;
                }
                $current = null;
                $turns[] = self::turn('user', trim($text), $m->ts);

                continue;
            }
            if ($m->type === 'ask' && in_array($ask, ['followup', 'plan_mode_respond'], true)) {
                $v = json_decode($text);
                if (is_string($v->question ?? null)) {
                    $text = $v->question;
                } elseif (is_string($v->response ?? null)) {
                    $text = $v->response;
                }
            } elseif ($say === 'tool' || $ask === 'tool') {
                $files = self::writes($text);
                if (! $files) {
                    continue;
                }
                $text = '';
            } elseif (! ($m->type === 'say' && $say === 'text') && $say !== 'completion_result' && $ask !== 'completion_result') {
                continue;
            }
            $current ??= self::turn('assistant', '', $m->ts);
            $text = trim($text);
            if ($text !== '' && ! str_ends_with($current['text'], $text)) {
                $current['text'] .= ($current['text'] === '' ? '' : "\n\n").$text;
            }
            foreach ($files as $write) {
                $id = implode("\0", [$write['path'], $write['kind'], $write['text']]);
                if (isset($seen[$id])) {
                    continue;
                }
                $seen[$id] = true;
                $current['files'][] = $write;
            }
        }
        if ($current !== null) {
            $turns[] = $current;
        }

        return ['format' => 'cline', 'harness' => $cline ? 'Cline' : 'Roo Code', 'startedAt' => self::iso($messages[0]->ts), 'turns' => array_values(array_filter($turns, static fn ($t) => $t['text'] !== '' || $t['files']))];
    }
}
