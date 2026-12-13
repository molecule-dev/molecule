<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use RuntimeException;

final class MadladTranslation
{
    /** @var list<int> */
    private const array RETRYABLE = [502, 503, 504];

    /** @var array<string,string> */
    private const array CHINESE = [
        'zh' => 'zh', 'zh-cn' => 'zh', 'zh-sg' => 'zh', 'zh-hans' => 'zh',
        'zh-tw' => 'zh_Hant', 'zh-hk' => 'zh_Hant', 'zh-mo' => 'zh_Hant', 'zh-hant' => 'zh_Hant',
    ];

    /** @var array<string,string> */
    private const array ALIASES = ['nb' => 'no', 'iw' => 'he', 'in' => 'id', 'tl' => 'fil'];

    public string $name = 'madlad';

    private string $baseUrl;

    private string $apiKey;

    private int $batchSize;

    private int $beamSize;

    private int $maxLength;

    private int $timeoutMs;

    /** @var list<string>|null */
    private ?array $languagesCache = null;

    private int $charactersTranslated = 0;

    /** @var (callable(int):void)|null */
    private mixed $sleepMs;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], private ClientInterface $http = new Client)
    {
        $this->baseUrl = rtrim((string) ($config['baseUrl'] ?? (getenv('MADLAD_BASE_URL') ?: 'http://127.0.0.1:8765')), '/');
        $this->apiKey = (string) ($config['apiKey'] ?? (getenv('MADLAD_API_KEY') ?: ''));
        $this->batchSize = max(1, (int) ($config['batchSize'] ?? 32));
        $this->beamSize = (int) ($config['beamSize'] ?? 1);
        $this->maxLength = (int) ($config['maxLength'] ?? 256);
        $this->timeoutMs = (int) ($config['timeoutMs'] ?? 600000);
        $this->sleepMs = is_callable($config['sleepMs'] ?? null) ? $config['sleepMs'] : null;
    }

    /** @param list<string>|null $known */
    public static function toMadladLanguage(string $code, ?array $known = null): string
    {
        $trimmed = trim($code);
        if ($known !== null && in_array($trimmed, $known, true)) {
            return $trimmed;
        }
        $lower = str_replace('_', '-', strtolower($trimmed));
        if (isset(self::CHINESE[$lower])) {
            return self::CHINESE[$lower];
        }
        if (str_starts_with($lower, 'zh-')) {
            return preg_match('/-(hant|tw|hk|mo)(-|$)/', $lower) === 1 ? 'zh_Hant' : 'zh';
        }
        $base = explode('-', $lower)[0];

        return self::ALIASES[$base] ?? $base;
    }

    /**
     * @param  list<string>  $protect
     * @return array{pieces:list<string>,originals:list<string>}
     */
    public static function splitProtected(string $text, array $protect): array
    {
        $tokens = array_values(array_unique(array_filter($protect, static fn (string $t): bool => $t !== '')));
        if ($tokens === []) {
            return ['pieces' => [$text], 'originals' => []];
        }
        usort($tokens, static fn (string $a, string $b): int => strlen($b) <=> strlen($a));
        $pattern = '/'.implode('|', array_map(static fn (string $t): string => preg_quote($t, '/'), $tokens)).'/';
        preg_match_all($pattern, $text, $matches, PREG_OFFSET_CAPTURE);
        $pieces = [];
        $originals = [];
        $last = 0;
        foreach ($matches[0] as [$match, $offset]) {
            $pieces[] = substr($text, $last, $offset - $last);
            $originals[] = $match;
            $last = $offset + strlen($match);
        }
        $pieces[] = substr($text, $last);

        return ['pieces' => $pieces, 'originals' => $originals];
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{translations:list<array{text:string,detectedSourceLang:string}>}
     */
    public function translate(array $params): array
    {
        $raw = $params['text'] ?? [];
        $texts = is_array($raw) ? array_values(array_map('strval', $raw)) : [(string) $raw];
        $detected = (string) ($params['sourceLang'] ?? '');
        if ($texts === []) {
            return ['translations' => []];
        }
        $known = $this->languages();
        $target = self::toMadladLanguage((string) ($params['targetLang'] ?? ''), $known);
        if (! in_array($target, $known, true)) {
            throw new RuntimeException("MADLAD-400 has no target language \"{$params['targetLang']}\" (looked for <2{$target}>).");
        }
        foreach ($texts as $t) {
            $this->charactersTranslated += mb_strlen($t, 'UTF-8');
        }

        $protect = is_array($params['protect'] ?? null) ? array_values(array_map('strval', $params['protect'])) : [];
        $splits = array_map(static fn (string $t): array => self::splitProtected($t, $protect), $texts);
        /** @var array<int,string> $out */
        $out = [];
        $todo = array_keys($texts);

        $open = mb_chr(0x27E6, 'UTF-8');
        $close = mb_chr(0x27E7, 'UTF-8');
        $forms = [
            ['write' => static fn (int $i): string => "[{$i}]", 'find' => '/\[\s*(\d+)\s*\]/u'],
            ['write' => static fn (int $i): string => "<x{$i}/>", 'find' => '/<\s*x\s*(\d+)\s*\/?\s*>/u'],
            ['write' => static fn (int $i): string => "{$open}{$i}{$close}", 'find' => '/'.preg_quote($open, '/').'\s*(\d+)\s*'.preg_quote($close, '/').'/u'],
        ];

        foreach ($forms as $form) {
            if ($todo === []) {
                break;
            }
            $batchInputs = [];
            foreach ($todo as $i) {
                $batchInputs[] = self::maskWith($splits[$i]['pieces'], $form['write']);
            }
            $translated = $this->send($batchInputs, $target);
            $failed = [];
            foreach ($todo as $k => $index) {
                $originals = $splits[$index]['originals'];
                $tr = $translated[$k] ?? '';
                if (self::markersIntact($tr, count($originals), $form['find'])) {
                    $out[$index] = self::unmaskWith($tr, $originals, $form['find']);
                } else {
                    $failed[] = $index;
                }
            }
            $todo = $failed;
        }

        if ($todo !== []) {
            $jobs = [];
            foreach ($todo as $index) {
                foreach ($splits[$index]['pieces'] as $p => $piece) {
                    if (preg_match('/[\p{L}\p{N}]/u', $piece) === 1) {
                        $jobs[] = ['index' => $index, 'p' => $p, 'text' => trim($piece)];
                    }
                }
            }
            $translated = $jobs !== [] ? $this->send(array_column($jobs, 'text'), $target) : [];
            $pieceMap = [];
            foreach ($todo as $index) {
                $pieceMap[$index] = $splits[$index]['pieces'];
            }
            foreach ($jobs as $k => $job) {
                $pieceMap[$job['index']][$job['p']] = $translated[$k] ?? '';
            }
            foreach ($todo as $index) {
                $out[$index] = self::assemblePieces($splits[$index]['pieces'], array_values($pieceMap[$index]), $splits[$index]['originals']);
            }
        }
        ksort($out);

        return ['translations' => array_values(array_map(static fn (string $t): array => ['text' => $t, 'detectedSourceLang' => $detected], $out))];
    }

    /** @return list<array{language:string,name:string}> */
    public function getSupportedLanguages(?string $type = null): array
    {
        return array_map(static function (string $code): array {
            $tag = str_replace('_', '-', $code);
            $name = class_exists(\Locale::class) ? (\Locale::getDisplayName($tag, 'en') ?: $code) : $code;

            return ['language' => $code, 'name' => $name];
        }, $this->languages());
    }

    /** @return array{characterCount:int,characterLimit:float} */
    public function getUsage(): array
    {
        return ['characterCount' => $this->charactersTranslated, 'characterLimit' => INF];
    }

    /** @return list<string> */
    private function languages(): array
    {
        if ($this->languagesCache !== null) {
            return $this->languagesCache;
        }
        $body = $this->request('GET', '/languages');
        $langs = is_array($body['languages'] ?? null) ? array_values(array_map('strval', $body['languages'])) : [];
        $this->languagesCache = $langs;

        return $langs;
    }

    /**
     * @param  list<string>  $texts
     * @return list<string>
     */
    private function send(array $texts, string $target): array
    {
        $out = [];
        foreach (array_chunk($texts, max(1, $this->batchSize)) as $chunk) {
            $body = $this->request('POST', '/translate', [
                'texts' => $chunk,
                'target' => $target,
                'beamSize' => $this->beamSize,
                'maxLength' => $this->maxLength,
            ]);
            foreach (is_array($body['translations'] ?? null) ? $body['translations'] : [] as $t) {
                $out[] = (string) $t;
            }
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>|null  $body
     * @return array<string,mixed>
     */
    private function request(string $method, string $path, ?array $body = null): array
    {
        $url = $this->baseUrl.$path;
        $lastError = null;
        for ($attempt = 0; $attempt <= 3; $attempt++) {
            if ($attempt > 0) {
                $delayMs = 500 * (2 ** $attempt);
                if ($this->sleepMs !== null) {
                    ($this->sleepMs)($delayMs);
                } else {
                    usleep($delayMs * 1000);
                }
            }
            $headers = [];
            if ($body !== null) {
                $headers['Content-Type'] = 'application/json';
            }
            if ($this->apiKey !== '') {
                $headers['Authorization'] = 'Bearer '.$this->apiKey;
            }
            $options = ['headers' => $headers, 'timeout' => $this->timeoutMs / 1000.0, 'http_errors' => false];
            if ($body !== null) {
                $options['json'] = $body;
            }
            try {
                $response = $this->http->request($method, $url, $options);
            } catch (GuzzleException $e) {
                $lastError = $e;

                continue;
            }
            $status = $response->getStatusCode();
            $text = (string) $response->getBody();
            if ($status >= 200 && $status < 300) {
                $decoded = json_decode($text, true, flags: JSON_THROW_ON_ERROR);

                return is_array($decoded) ? $decoded : [];
            }
            $detail = substr($text, 0, 200) ?: "HTTP {$status}";
            $parsed = json_decode($text, true);
            if (is_array($parsed) && is_string($parsed['error'] ?? null)) {
                $detail = $parsed['error'];
            }
            $err = new RuntimeException("MADLAD sidecar {$path} error ({$status}): {$detail}", $status);
            if (! in_array($status, self::RETRYABLE, true)) {
                throw $err;
            }
            $lastError = $err;
        }
        throw new RuntimeException("MADLAD sidecar at {$this->baseUrl} did not answer {$path}", 0, $lastError);
    }

    /**
     * @param  list<string>  $pieces
     * @param  callable(int):string  $write
     */
    private static function maskWith(array $pieces, callable $write): string
    {
        $out = '';
        foreach ($pieces as $i => $piece) {
            $out .= ($i === 0 ? '' : $write($i - 1)).$piece;
        }

        return $out;
    }

    private static function markersIntact(string $translated, int $count, string $pattern): bool
    {
        preg_match_all($pattern, $translated, $matches);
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

    /** @param list<string> $originals */
    private static function unmaskWith(string $translated, array $originals, string $pattern): string
    {
        return (string) preg_replace_callback($pattern, static fn (array $m): string => $originals[(int) $m[1]] ?? $m[0], $translated);
    }

    /**
     * @param  list<string>  $pieces
     * @param  list<string>  $translatedPieces
     * @param  list<string>  $originals
     */
    private static function assemblePieces(array $pieces, array $translatedPieces, array $originals): string
    {
        $out = '';
        foreach ($pieces as $i => $piece) {
            $segment = $piece;
            if (preg_match('/[\p{L}\p{N}]/u', $piece) === 1) {
                preg_match('/^\s*/u', $piece, $lm);
                preg_match('/\s*$/u', $piece, $tm);
                $segment = ($lm[0] ?? '').trim($translatedPieces[$i] ?? '').($tm[0] ?? '');
            }
            $out .= ($i === 0 ? '' : ($originals[$i - 1] ?? '')).$segment;
        }

        return $out;
    }
}
