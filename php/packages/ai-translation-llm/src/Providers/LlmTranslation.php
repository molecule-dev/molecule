<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\AI;
use Molecule\Core\MediaChatError;

final class LlmTranslation
{
    public readonly string $name;

    private int $characters = 0;

    /** @param array{ai?:object,batchSize?:int,instructions?:string,model?:string,temperature?:float} $config */
    public function __construct(private readonly AI $ai, private readonly array $config = [])
    {
        $this->name = 'llm';
    }

    private static function language(string $code): string
    {
        return match (strtolower($code)) {
            'pt-br' => 'Brazilian Portuguese','pt-pt' => 'European Portuguese','en-us' => 'American English','en-gb' => 'British English','zh-cn' => 'Chinese (China)',default => \Locale::getDisplayName($code, 'en') ?: $code
        };
    }

    /** @return list<array{language:string,name:string}> */
    public function getSupportedLanguages(?string $type = null): array
    {
        return array_map(static fn ($language) => ['language' => $language, 'name' => self::language($language)], explode(' ', 'af am ar az be bg bn bs ca cs cy da de el en es et eu fa fi fil fr ga gl gu ha he hi hr hu hy id ig is it ja ka kk km kn ko ky lo lt lv mk ml mn mr ms mt my nb ne nl pa pl pt pt-BR ro ru si sk sl sq sr sv sw ta te th tr uk ur uz vi yo zh zh-TW zu'));
    }

    /** @return array{characterCount:int,characterLimit:float} */
    public function getUsage(): array
    {
        return ['characterCount' => $this->characters, 'characterLimit' => INF];
    }

    private static function length(string $s): int
    {
        return intdiv(strlen(mb_convert_encoding($s, 'UTF-16LE', 'UTF-8')), 2);
    }

    /** @param array<string,mixed> $params
     * @return array{translations:list<array{text:string,detectedSourceLang:string}>} */
    public function translate(array $params): array
    {
        $texts = (array) $params['text'];
        $tokens = array_values(array_unique(array_filter($params['protect'] ?? [], static fn ($s) => $s !== '')));
        usort($tokens, static fn ($a, $b) => self::length($b) <=> self::length($a));
        $pattern = '~'.implode('|', array_map(static fn ($token) => preg_quote($token, '~'), $tokens)).'~';
        $masked = $out = $originals = [];
        foreach ($texts as $i => $text) {
            $originals[$i] = [];
            $masked[$i] = $tokens ? preg_replace_callback($pattern, static function ($m) use (&$originals, $i) {
                $originals[$i][] = $m[0];

                return '⟦'.(count($originals[$i]) - 1).'⟧';
            }, $text) ?? $text : $text;
        }
        foreach (array_chunk(array_keys($texts), max(1, $this->config['batchSize'] ?? 40)) as $indices) {
            $this->batch($indices, $masked, $originals, $out, $params);
        }
        $this->characters += self::length(implode('', $texts));
        ksort($out);

        return ['translations' => array_values(array_map(static fn ($text) => ['text' => $text, 'detectedSourceLang' => $params['sourceLang'] ?? ''], $out))];
    }

    /** @param list<int> $indices
     * @param array<int,string> $masked
     * @param array<int,list<string>> $originals
     * @param array<int,string> $out
     * @param array<string,mixed> $params */
    private function batch(array $indices, array $masked, array $originals, array &$out, array $params): void
    {
        if (! $indices) {
            return;
        }
        $strings = array_map(static fn ($i) => $masked[$i], $indices);
        $answers = $this->ask($strings, $params);
        $failed = [];
        foreach ($indices as $k => $i) {
            $text = $answers[$k] ?? null;
            if ($text !== null) {
                $out[$i] = self::restore($text, $originals[$i]);
                preg_match_all('/⟦([0-9]+)⟧/', $text, $matches);
                $numbers = array_map('intval', $matches[1]);
                sort($numbers);
                if ($numbers === array_keys($originals[$i])) {
                    continue;
                }
            }
            $failed[] = $i;
        }
        if (! $failed) {
            return;
        }
        if (count($indices) === 1) {
            $i = $indices[0];
            $answer = $this->ask($strings, $params);
            if ($answer) {
                $out[$i] = self::restore($answer[0], $originals[$i]);
            }
            $out[$i] ??= $masked[$i];

            return;
        }
        $half = (int) ceil(count($failed) / 2);
        $this->batch(array_slice($failed, 0, $half), $masked, $originals, $out, $params);
        $this->batch(array_slice($failed, $half), $masked, $originals, $out, $params);
    }

    /** @param list<string> $originals */
    private static function restore(string $text, array $originals): string
    {
        return preg_replace_callback('/⟦([0-9]+)⟧/', static fn ($m) => $originals[(int) $m[1]] ?? $m[0], $text) ?? $text;
    }

    /** @param list<string> $strings
     * @param array<string,mixed> $params
     * @return list<string>|null */
    private function ask(array $strings, array $params): ?array
    {
        $target = $params['targetLang'];
        $from = ! empty($params['sourceLang']) ? self::language($params['sourceLang']) : 'the source language (detect it)';
        $lines = ['You are a professional software localizer. Translate every string from '.$from.' into '.self::language($target).' (language code "'.$target.'").',
            'The input is a JSON object {"strings": [...]}. Answer with ONLY a JSON object {"translations": [...]} holding exactly one translation per input string, in the same order — no commentary, no code fences.',
            'Rules:',
            '- Tokens like ⟦0⟧ are placeholders for values filled in later. Copy each one exactly, once. You may move a token to where the grammar of the target language needs it. Never translate, renumber, drop or add a token.',
            '- Keep literal escape sequences such as \\n exactly as written, and keep any leading or trailing spaces.',
            '- These are short user-interface texts: buttons, labels, messages. Use the wording a native app in that language would use, and match the tone and length of the source.',
            '- Keep product names, brand names, code, file names and URLs unchanged.',
            '- If a string is already in the target language, or cannot be translated (a number, a symbol), return it unchanged.',
        ];
        if (! empty($params['context'])) {
            $lines[] = 'Context about these texts: '.$params['context'];
        }
        if (! empty($this->config['instructions'])) {
            $lines[] = $this->config['instructions'];
        }
        $provider = $this->config['ai'] ?? $this->ai->requireProvider();
        if (! is_callable([$provider, 'chat'])) {
            throw new \RuntimeException('AI provider does not implement chat.');
        }
        $content = json_encode(compact('strings'), JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        $request = ['system' => implode("\n", $lines), 'messages' => [['role' => 'user', 'content' => $content]]];
        foreach (['model', 'temperature'] as $key) {
            if (isset($this->config[$key])) {
                $request[$key] = $this->config[$key];
            }
        }
        $request['maxTokens'] = max(1024, self::length(implode('', $strings)) * 4);
        $answer = '';
        foreach ($provider->chat($request) as $event) {
            if ($event['type'] === 'text') {
                $answer .= $event['content'];
            } elseif ($event['type'] === 'error') {
                throw new MediaChatError('Translation model error: '.$event['message'], $event['errorKey'] ?? null);
            }
        }
        $start = strpos($answer, '{');
        $end = strrpos($answer, '}');
        if ($start === false || $end === false || $end <= $start) {
            return null;
        }
        $list = json_decode(substr($answer, $start, $end - $start + 1))->translations ?? null;
        if (! is_array($list) || count($list) !== count($strings) || count(array_filter($list, 'is_string')) !== count($list)) {
            return null;
        }

        return array_values($list);
    }
}
