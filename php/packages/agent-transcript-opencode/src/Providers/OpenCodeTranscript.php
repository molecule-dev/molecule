<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\JsonTranscript;

final class OpenCodeTranscript extends JsonTranscript
{
    public string $format {get => 'opencode'; }

    public string $label {get => 'OpenCode'; }

    protected function failure(string $file): string
    {
        return "Not an OpenCode transcript$file: expected the JSON `opencode export` prints.";
    }

    protected function accepts(\stdClass $data): bool
    {
        if (! is_string($data->info->id ?? null) || self::iso($data->info->time->created ?? null) === null || ! is_array($data->messages ?? null)) {
            return false;
        }
        foreach ($data->messages as $m) {
            if (! in_array($m->info->role ?? null, ['user', 'assistant'], true) || ! is_array($m->parts ?? null)) {
                return false;
            }
        }

        return true;
    }

    /** @return list<array{path:string,kind:string,text:string,complete:bool}> */
    private static function writes(\stdClass $part): array
    {
        if (($part->state->status ?? null) !== 'completed') {
            return [];
        }
        $in = $part->state->input ?? null;
        $path = $in->filePath ?? null;
        $tool = $part->tool ?? null;
        if ($tool === 'apply_patch' && is_string($in->patchText ?? null)) {
            $out = [];
            $file = null;
            $body = [];
            $kind = 'edit';
            foreach ([...self::lines($in->patchText), '*** End Patch'] as $line) {
                if (str_starts_with($line, '*** ')) {
                    if ($file !== null) {
                        $out[] = ['path' => $file, 'kind' => $kind, 'text' => implode("\n", $body), 'complete' => true];
                    }
                    $file = null;
                    $body = [];
                    if (preg_match('/^\*\*\* (Add|Update) File: (.+)$/', $line, $m)) {
                        $file = trim($m[2]);
                        $kind = $m[1] === 'Add' ? 'create' : 'edit';
                    }
                } elseif ($file !== null && str_starts_with($line, '+')) {
                    $body[] = substr($line, 1);
                }
            }

            return $out;
        }
        if (! is_string($path) || $path === '') {
            return [];
        }
        $text = match ($tool) {
            'edit' => $in->newString ?? null,'write' => $in->content ?? null,default => null
        };

        return is_string($text) ? [['path' => $path, 'kind' => $tool === 'edit' ? 'edit' : 'create', 'text' => $text, 'complete' => true]] : [];
    }

    protected function session(\stdClass $data): array
    {
        $turns = [];
        $current = null;
        foreach ($data->messages as $m) {
            $parts = [];
            $files = [];
            foreach ($m->parts as $p) {
                if (($p->type ?? null) === 'text' && empty($p->synthetic) && empty($p->ignored) && is_string($p->text ?? null) && trim($p->text) !== '') {
                    $parts[] = trim($p->text);
                }
                if (($p->type ?? null) === 'tool' && $p instanceof \stdClass) {
                    array_push($files, ...self::writes($p));
                }
            }
            $text = implode("\n\n", $parts);
            $time = $m->info->time->created ?? null;
            if ($m->info->role === 'user') {
                if ($text === '') {
                    continue;
                }
                if ($current !== null) {
                    $turns[] = $current;
                }
                $current = null;
                $turns[] = self::turn('user', $text, $time);
            } else {
                $current ??= self::turn('assistant', '', $time, $m->info->modelID ?? null);
                if ($text !== '') {
                    $current['text'] .= ($current['text'] === '' ? '' : "\n\n").$text;
                }
                array_push($current['files'], ...$files);
            }
        }
        if ($current !== null) {
            $turns[] = $current;
        }
        $session = ['turns' => array_values(array_filter($turns, static fn ($t) => $t['text'] !== '' || $t['files'])), 'startedAt' => self::iso($data->info->time->created)];
        if (is_string($data->info->version ?? null)) {
            $session['harnessVersion'] = $data->info->version;
        }

        return $session;
    }
}
