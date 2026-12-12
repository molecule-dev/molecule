<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\JsonTranscript;

final class CopilotTranscript extends JsonTranscript
{
    public string $format {get => 'copilot-chat'; }

    public string $label {get => 'GitHub Copilot Chat'; }

    protected function failure(string $file): string
    {
        return "Not a GitHub Copilot Chat transcript$file: expected the chat.json VS Code's \"Export Chat…\" saves.";
    }

    protected function accepts(\stdClass $data): bool
    {
        if (! is_string($data->responderUsername ?? null) || ! is_array($data->requests ?? null)) {
            return false;
        }
        foreach ($data->requests as $request) {
            $message = $request->message ?? null;
            if (! is_string($message) && ! is_object($message) && ! is_array($message)) {
                return false;
            }
            if (isset($request->response) && ! is_array($request->response)) {
                return false;
            }
        }

        return true;
    }

    private static function path(mixed $uri): string
    {
        while (isset($uri->uri)) {
            $uri = $uri->uri;
        }

        return $uri->fsPath ?? $uri->path ?? '';
    }

    protected function session(\stdClass $data): array
    {
        $turns = [];
        foreach ($data->requests as $request) {
            if ($request->hiddenFromTranscript ?? false) {
                continue;
            }
            $question = trim(is_string($request->message) ? $request->message : ($request->message->text ?? ''));
            $time = $request->timestamp ?? null;
            if ($question !== '' && empty($request->isSystemInitiated)) {
                $turns[] = self::turn('user', $question, $time);
            }
            $text = '';
            $files = [];
            foreach ($request->response ?? [] as $part) {
                if (! is_object($part)) {
                    continue;
                }
                if (! property_exists($part, 'kind') && is_string($part->value ?? null)) {
                    $text .= $part->value;
                } elseif (($part->kind ?? null) === 'inlineReference') {
                    $pieces = explode('/', self::path($part->inlineReference ?? null));
                    $label = $part->name ?? end($pieces);
                    if ($label !== '') {
                        $text .= '`'.$label.'`';
                    }
                } elseif (($part->kind ?? null) === 'textEditGroup') {
                    $path = self::path($part->uri ?? null);
                    $inserted = [];
                    foreach (is_array($part->edits ?? null) ? $part->edits : [] as $group) {
                        if (! is_array($group)) {
                            continue;
                        }
                        foreach ($group as $edit) {
                            if (is_string($edit->text ?? null) && $edit->text !== '') {
                                $inserted[] = $edit->text;
                            }
                        }
                    }
                    if ($path !== '' && $inserted) {
                        $files[] = ['path' => $path, 'kind' => 'edit', 'text' => implode("\n", $inserted), 'complete' => true];
                    }
                }
            }
            $text = trim($text);
            if ($text === '' && ! $files) {
                continue;
            }
            $last = array_key_last($turns);
            if ($last !== null && $turns[$last]['role'] === 'assistant') {
                $turns[$last]['text'] = implode("\n\n", array_filter([$turns[$last]['text'], $text], static fn ($s) => $s !== ''));
                array_push($turns[$last]['files'], ...$files);
            } else {
                $turn = self::turn('assistant', $text, $time, $request->modelId ?? null);
                $turn['files'] = $files;
                $turns[] = $turn;
            }
        }
        $session = ['turns' => $turns];
        if (isset($turns[0]['timestamp'])) {
            $session['startedAt'] = $turns[0]['timestamp'];
        }
        if (stripos($data->responderUsername, 'copilot') === false) {
            $session['harness'] = 'VS Code Chat ('.$data->responderUsername.')';
        }

        return $session;
    }
}
