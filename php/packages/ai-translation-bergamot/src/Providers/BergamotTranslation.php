<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class BergamotTranslation
{
    private const string PIVOT = 'en';

    /** @var array<string,string> */
    private const array CHINESE = [
        'zh' => 'zh-Hans', 'zh-cn' => 'zh-Hans', 'zh-sg' => 'zh-Hans', 'zh-hans' => 'zh-Hans',
        'zh-tw' => 'zh-Hant', 'zh-hk' => 'zh-Hant', 'zh-mo' => 'zh-Hant', 'zh-hant' => 'zh-Hant',
    ];

    /** @var array<string,string> */
    private const array ALIASES = ['no' => 'nb', 'iw' => 'he', 'in' => 'id', 'tl' => 'fil'];

    public string $name = 'bergamot';

    /** @var list<array{fromLang:string,toLang:string,version?:string,fileType?:string}> */
    private array $records;

    /** @var (callable(array{models:list<array<string,mixed>>,texts:list<string>,html:bool}):list<string>)|null */
    private mixed $engine;

    private int $charactersTranslated = 0;

    /**
     * @param  array<string,mixed>  $config
     * @param  (callable(array{models:list<array<string,mixed>>,texts:list<string>,html:bool}):list<string>)|null  $engine
     */
    public function __construct(array $config = [], ?callable $engine = null)
    {
        $this->records = is_array($config['records'] ?? null) ? array_values($config['records']) : [];
        $this->engine = $engine ?? (is_callable($config['engine'] ?? null) ? $config['engine'] : null);
    }

    public static function toBergamotLanguage(string $code): string
    {
        $lower = str_replace('_', '-', strtolower(trim($code)));
        if (isset(self::CHINESE[$lower])) {
            return self::CHINESE[$lower];
        }
        if (str_starts_with($lower, 'zh-')) {
            return preg_match('/-(hant|tw|hk|mo)(-|$)/', $lower) === 1 ? 'zh-Hant' : 'zh-Hans';
        }
        $base = explode('-', $lower)[0];

        return self::ALIASES[$base] ?? $base;
    }

    public static function languageName(string $code): string
    {
        if (class_exists(\Locale::class)) {
            $display = \Locale::getDisplayName($code, 'en');
            if (is_string($display)) {
                return $display;
            }
        }

        return $code;
    }

    /**
     * @param  list<string>  $protect
     * @return list<array{text:string,spaceBefore:bool,spaceAfter:bool}>
     */
    public static function findProtected(string $text, array $protect): array
    {
        $pattern = self::protectPattern($protect);
        if ($pattern === null) {
            return [];
        }
        preg_match_all($pattern, $text, $matches, PREG_OFFSET_CAPTURE);
        $len = strlen($text);
        $spans = [];
        foreach ($matches[0] as [$match, $offset]) {
            $end = $offset + strlen($match);
            $spans[] = [
                'text' => $match,
                'spaceBefore' => $offset > 0 && preg_match('/\s/', $text[$offset - 1]) === 1,
                'spaceAfter' => $end < $len && preg_match('/\s/', $text[$end]) === 1,
            ];
        }

        return $spans;
    }

    /** @param list<string> $protect */
    public static function maskTokens(string $text, array $protect): string
    {
        $pattern = self::protectPattern($protect);
        if ($pattern === null) {
            return $text;
        }
        $open = mb_chr(0x27E6, 'UTF-8');
        $close = mb_chr(0x27E7, 'UTF-8');
        $i = 0;

        return (string) preg_replace_callback($pattern, static function () use (&$i, $open, $close): string {
            return $open.($i++).$close;
        }, $text);
    }

    public static function tokensIntact(string $translated, int $count): bool
    {
        $open = preg_quote(mb_chr(0x27E6, 'UTF-8'), '/');
        $close = preg_quote(mb_chr(0x27E7, 'UTF-8'), '/');
        preg_match_all("/{$open}\\s*(\\d+)\\s*{$close}/u", $translated, $matches);
        $found = array_map('intval', $matches[1]);
        sort($found);
        if (count($found) !== $count) {
            return false;
        }
        foreach ($found as $i => $n) {
            if ($n !== $i) {
                return false;
            }
        }

        return true;
    }

    /** @param list<array{text:string,spaceBefore:bool,spaceAfter:bool}> $spans */
    public static function unmaskTokens(string $translated, array $spans): string
    {
        $open = preg_quote(mb_chr(0x27E6, 'UTF-8'), '/');
        $close = preg_quote(mb_chr(0x27E7, 'UTF-8'), '/');

        return (string) preg_replace_callback("/{$open}\\s*(\\d+)\\s*{$close}/u", static function (array $m) use ($spans): string {
            $idx = (int) $m[1];

            return $spans[$idx]['text'] ?? $m[0];
        }, $translated);
    }

    /** @param list<string> $protect */
    public static function maskHtml(string $text, array $protect, bool $callerMarkup): string
    {
        $pattern = self::protectPattern($protect);
        if ($pattern === null) {
            return $callerMarkup ? $text : self::escapeHtml($text);
        }
        preg_match_all($pattern, $text, $matches, PREG_OFFSET_CAPTURE);
        $out = '';
        $last = 0;
        $i = 0;
        foreach ($matches[0] as [$match, $offset]) {
            $between = substr($text, $last, $offset - $last);
            $out .= ($callerMarkup ? $between : self::escapeHtml($between)).'<x id="'.($i++).'"></x>';
            $last = $offset + strlen($match);
        }
        $rest = substr($text, $last);

        return $out.($callerMarkup ? $rest : self::escapeHtml($rest));
    }

    /** @param list<array{text:string,spaceBefore:bool,spaceAfter:bool}> $spans */
    public static function unmaskHtml(string $translated, array $spans, string $source, bool $callerMarkup): string
    {
        $decoded = $callerMarkup ? $translated : self::decodeEntities($translated);
        $noSpace = '/[\p{Han}\p{Hiragana}\p{Katakana}\p{Thai}\p{Lao}\p{Khmer}\p{Myanmar}\x{3000}-\x{303F}\x{FF00}-\x{FFEF}]/u';
        $pattern = '/([^\S\n]*)<x id="(\d+)"><\/x>([^\S\n]*)/u';
        $restored = '';
        $pos = 0;
        preg_match_all($pattern, $decoded, $matches, PREG_OFFSET_CAPTURE);
        foreach ($matches[0] as $k => [$full, $offset]) {
            $restored .= substr($decoded, $pos, $offset - $pos);
            $before = $matches[1][$k][0];
            $idx = (int) $matches[2][$k][0];
            $after = $matches[3][$k][0];
            if (! isset($spans[$idx])) {
                $restored .= $full;
            } else {
                $span = $spans[$idx];
                $prefix = substr($decoded, 0, $offset);
                $prev = $prefix !== '' ? mb_substr($prefix, -1, 1, 'UTF-8') : '';
                $suffix = substr($decoded, $offset + strlen($full));
                $next = $suffix !== '' ? mb_substr($suffix, 0, 1, 'UTF-8') : '';
                $spaceBefore = $prev !== '' && preg_match($noSpace, $prev) !== 1 && ($before !== '' || $span['spaceBefore']);
                $spaceAfter = $next !== '' && preg_match($noSpace, $next) !== 1 && ($after !== '' || ($span['spaceAfter'] && preg_match('/[\p{L}\p{N}]/u', $next) === 1));
                $restored .= ($spaceBefore ? ' ' : '').$span['text'].($spaceAfter ? ' ' : '');
            }
            $pos = $offset + strlen($full);
        }
        $restored .= substr($decoded, $pos);
        if (preg_match('/^\s/u', $source) !== 1) {
            $restored = (string) preg_replace('/^\s+/u', '', $restored);
        }
        if (preg_match('/\s$/u', $source) !== 1) {
            $restored = (string) preg_replace('/\s+$/u', '', $restored);
        }

        return $restored;
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{translations:list<array{text:string,detectedSourceLang:string}>}
     */
    public function translate(array $params): array
    {
        $raw = $params['text'] ?? [];
        $texts = is_array($raw) ? array_values(array_map('strval', $raw)) : [(string) $raw];
        $source = self::toBergamotLanguage((string) ($params['sourceLang'] ?? self::PIVOT));
        $target = self::toBergamotLanguage((string) ($params['targetLang'] ?? ''));
        if ($texts === []) {
            return ['translations' => []];
        }
        foreach ($texts as $t) {
            $this->charactersTranslated += mb_strlen($t, 'UTF-8');
        }
        if ($source === $target) {
            return ['translations' => array_map(static fn (string $t): array => ['text' => $t, 'detectedSourceLang' => $source], $texts)];
        }
        $models = $this->route($source, $target);
        $protect = is_array($params['protect'] ?? null) ? array_values(array_map('strval', $params['protect'])) : [];
        $callerMarkup = array_key_exists('tagHandling', $params) && $params['tagHandling'] !== null;
        $spans = array_map(static fn (string $t): array => self::findProtected($t, $protect), $texts);
        /** @var array<int,string> $out */
        $out = [];

        if (! $callerMarkup) {
            $masked = array_map(static fn (string $t): string => self::maskTokens($t, $protect), $texts);
            $translated = $this->invokeEngine($models, $masked, false);
            foreach ($translated as $i => $tr) {
                if (self::tokensIntact($tr, count($spans[$i]))) {
                    $out[$i] = self::unmaskTokens($tr, $spans[$i]);
                }
            }
        }
        $retry = [];
        foreach (array_keys($texts) as $i) {
            if (! array_key_exists($i, $out)) {
                $retry[] = $i;
            }
        }
        if ($retry !== []) {
            $masked = array_map(static fn (int $i): string => self::maskHtml($texts[$i], $protect, $callerMarkup), $retry);
            $translated = $this->invokeEngine($models, $masked, true);
            foreach ($retry as $k => $index) {
                $out[$index] = self::unmaskHtml($translated[$k] ?? '', $spans[$index], $texts[$index], $callerMarkup);
            }
        }
        ksort($out);

        return ['translations' => array_values(array_map(static fn (string $t): array => ['text' => $t, 'detectedSourceLang' => $source], $out))];
    }

    /** @return list<array{language:string,name:string}> */
    public function getSupportedLanguages(string $type = 'source'): array
    {
        $codes = [self::PIVOT => true];
        foreach ($this->records as $rec) {
            $from = $rec['fromLang'];
            $to = $rec['toLang'];
            if ($type === 'source' && $to === self::PIVOT) {
                $codes[$from] = true;
            }
            if ($type === 'target' && $from === self::PIVOT) {
                $codes[$to] = true;
            }
        }
        $list = array_keys($codes);
        sort($list, SORT_STRING);

        return array_map(static fn (string $code): array => ['language' => $code, 'name' => self::languageName($code)], $list);
    }

    /** @return array{characterCount:int,characterLimit:float} */
    public function getUsage(): array
    {
        return ['characterCount' => $this->charactersTranslated, 'characterLimit' => INF];
    }

    /** @return list<array<string,mixed>> */
    private function route(string $source, string $target): array
    {
        $direct = $this->findModel($source, $target);
        if ($direct !== null) {
            return [$direct];
        }
        $first = $source === self::PIVOT ? null : $this->findModel($source, self::PIVOT);
        $second = $target === self::PIVOT ? null : $this->findModel(self::PIVOT, $target);
        $arrow = mb_chr(0x2192, 'UTF-8');
        $missing = [];
        if ($source !== self::PIVOT && $first === null) {
            $missing[] = $source.$arrow.self::PIVOT;
        }
        if ($target !== self::PIVOT && $second === null) {
            $missing[] = self::PIVOT.$arrow.$target;
        }
        if ($missing !== [] || ($first === null && $second === null)) {
            $detail = $missing !== [] ? implode(', ', $missing) : $source.$arrow.$target;
            throw new RuntimeException("Bergamot has no model for {$source}{$arrow}{$target} (missing: {$detail}). Use another translation provider for this language.");
        }
        $models = [];
        if ($first !== null) {
            $models[] = $first;
        }
        if ($second !== null) {
            $models[] = $second;
        }

        return $models;
    }

    /** @return array<string,mixed>|null */
    private function findModel(string $from, string $to): ?array
    {
        foreach ($this->records as $rec) {
            if ($rec['fromLang'] === $from && $rec['toLang'] === $to) {
                return $rec;
            }
        }

        return null;
    }

    /**
     * @param  list<array<string,mixed>>  $models
     * @param  list<string>  $texts
     * @return list<string>
     */
    private function invokeEngine(array $models, array $texts, bool $html): array
    {
        if ($this->engine === null) {
            throw new RuntimeException('Bergamot translation engine is not configured.');
        }

        return ($this->engine)(['models' => $models, 'texts' => $texts, 'html' => $html]);
    }

    /** @param list<string> $protect */
    private static function protectPattern(array $protect): ?string
    {
        $tokens = array_values(array_unique(array_filter($protect, static fn (string $t): bool => $t !== '')));
        if ($tokens === []) {
            return null;
        }
        usort($tokens, static fn (string $a, string $b): int => strlen($b) <=> strlen($a));
        $escaped = array_map(static fn (string $t): string => preg_quote($t, '/'), $tokens);

        return '/'.implode('|', $escaped).'/';
    }

    private static function escapeHtml(string $text): string
    {
        return str_replace(['&', '<', '>'], ['&amp;', '&lt;', '&gt;'], $text);
    }

    private static function decodeEntities(string $text): string
    {
        $named = ['amp' => '&', 'lt' => '<', 'gt' => '>', 'quot' => '"', 'apos' => "'", 'nbsp' => mb_chr(0x00A0, 'UTF-8')];

        return (string) preg_replace_callback('/&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/i', static function (array $m) use ($named): string {
            $entity = $m[1];
            if ($entity[0] !== '#') {
                return $named[strtolower($entity)] ?? $m[0];
            }
            $hex = $entity[1] === 'x' || $entity[1] === 'X';
            $cp = (int) ($hex ? hexdec(substr($entity, 2)) : substr($entity, 1));

            return mb_chr($cp, 'UTF-8');
        }, $text);
    }
}
