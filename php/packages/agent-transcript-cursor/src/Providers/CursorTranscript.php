<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\ChatTranscript;

final class CursorTranscript extends ChatTranscript
{
    public string $format {get => 'cursor'; }

    public string $label {get => 'Cursor'; }

    private const EXPORT = '/^_Exported on .+ from Cursor(?: \(([^)]+)\))?_\s*$/u';

    private const SPEAKER = '/^\*\*(User|Cursor)\*\*\s*$/u';

    public function detect(array $input): bool
    {
        $lines = array_values(array_filter(self::lines($input['text']), static fn ($l) => trim($l) !== ''));

        return count($lines) > 2 && str_starts_with($lines[0], '# ') && preg_match(self::EXPORT, $lines[1]) === 1 && array_any($lines, static fn ($line) => preg_match(self::SPEAKER, $line) === 1);
    }

    public function read(array $input): array
    {
        if (! $this->detect($input)) {
            $file = ($input['fileName'] ?? '') !== '' ? ' ('.$input['fileName'].')' : '';
            throw new \RuntimeException('Not a Cursor transcript'.$file.': expected a Cursor "Export Chat" Markdown file.');
        }
        $version = null;
        $turns = [];
        $role = null;
        $body = [];
        foreach (self::lines($input['text']) as $line) {
            if ($version === null && preg_match(self::EXPORT, $line, $header)) {
                $version = $header[1] ?? '';
            }
            if (preg_match(self::SPEAKER, $line, $m)) {
                self::append($turns, $role, self::body($body));
                $role = $m[1] === 'User' ? 'user' : 'assistant';
                $body = [];
            } else {
                $body[] = $line;
            }
        }
        self::append($turns, $role, self::body($body));
        $session = ['format' => $this->format, 'harness' => $this->label, 'turns' => $turns];
        if ($version !== null && $version !== '') {
            $session['harnessVersion'] = $version;
        }

        return $session;
    }

    /** @param list<string> $lines */
    private static function body(array $lines): string
    {
        while ($lines && trim(end($lines)) === '') {
            array_pop($lines);
        }
        if ($lines && trim(end($lines)) === '---') {
            array_pop($lines);
        }

        return implode("\n", $lines);
    }
}
