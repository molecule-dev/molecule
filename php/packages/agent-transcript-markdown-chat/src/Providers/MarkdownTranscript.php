<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\ChatTranscript;

final class MarkdownTranscript extends ChatTranscript
{
    public string $format {get => 'markdown-chat'; }

    public string $label {get => 'Markdown chat'; }

    private const NAME = '(user|human|you|me|assistant|ai|bot|model|agent|claude|chatgpt|gpt|gemini|copilot|cursor)';

    private const PATTERNS = [
        '/^#{1,4}\s+'.self::NAME.'\s*:?\s*$/iu',
        '/^\*\*'.self::NAME.'(?::\*\*|\*\*:?)\s*(.*)$/iu',
        '/^'.self::NAME.':\s*(.*)$/iu',
    ];

    /** @return list<array{role:string,text:string,files:list<mixed>}>|null */
    private function parse(string $text): ?array
    {
        $pattern = null;
        $fence = null;
        $role = null;
        $seen = [];
        $body = [];
        $turns = [];
        foreach (self::lines($text) as $line) {
            if (preg_match('/^\s*(`{3,}|~{3,})/u', $line, $f)) {
                if ($fence === null) {
                    $fence = $f[1][0];
                } elseif ($fence === $f[1][0]) {
                    $fence = null;
                }
            } elseif ($fence === null) {
                foreach ($pattern === null ? self::PATTERNS : [$pattern] as $style) {
                    if (! preg_match($style, $line, $m)) {
                        continue;
                    }
                    $pattern = $style;
                    self::append($turns, $role, implode("\n", $body));
                    $role = in_array(strtolower($m[1]), ['user', 'human', 'you', 'me'], true) ? 'user' : 'assistant';
                    $seen[$role] = true;
                    $rest = trim($m[2] ?? '');
                    $body = $rest !== '' ? [$rest] : [];

                    continue 2;
                }
            }
            if ($role !== null) {
                $body[] = $line;
            }
        }
        if (count($seen) !== 2) {
            return null;
        }
        self::append($turns, $role, implode("\n", $body));
        foreach ($turns as &$turn) {
            $turn['text'] = trim(preg_replace('/\n+-{3,}\s*$/', '', $turn['text']) ?? $turn['text']);
        }

        return $turns;
    }

    public function detect(array $input): bool
    {
        return $this->parse($input['text']) !== null;
    }

    public function read(array $input): array
    {
        $turns = $this->parse($input['text']);
        if ($turns === null) {
            $file = ($input['fileName'] ?? '') !== '' ? ' ('.$input['fileName'].')' : '';
            throw new \RuntimeException('Not a Markdown chat'.$file.': expected User and Assistant speaker markers (`## User`, `**User:**` or `User:`).');
        }

        return ['format' => $this->format, 'harness' => $this->label, 'turns' => $turns];
    }
}
