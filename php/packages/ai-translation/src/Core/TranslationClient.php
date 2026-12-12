<?php

declare(strict_types=1);

namespace Molecule\Core;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;
use SensitiveParameter;
use Throwable;

abstract class TranslationClient
{
    abstract public string $name {get; }

    abstract protected int $limit {get; }

    abstract protected int $retries {get; }

    /** @return array<string,string> */
    abstract protected function headers(): array;

    /** @param list<string> $texts
     * @param array<string,mixed> $options
     * @return list<array<string,string>> */
    abstract protected function batch(array $texts, array $options): array;

    public function __construct(#[SensitiveParameter] protected readonly string $key, protected readonly string $base, private readonly ClientInterface $http = new Client)
    {
        $url = parse_url($this->base);
        if (! $url || empty($url['host']) || ! in_array($url['scheme'] ?? '', ['http', 'https'], true) || array_intersect_key($url, array_flip(['user', 'pass', 'query', 'fragment'])) || preg_match('/[\x00-\x20\\\\]/', $this->base)) {
            throw new RuntimeException('Invalid translation API URL.');
        }
    }

    protected static function length(string $text): int
    {
        return intdiv(strlen(mb_convert_encoding($text, 'UTF-16LE', 'UTF-8')), 2);
    }

    /** @param array<string,mixed> $params
     * @return array{translations:list<array<string,string>>} */
    public function translate(array $params): array
    {
        $translations = [];
        $batch = [];
        $length = 0;
        foreach ((array) $params['text'] as $text) {
            $chars = self::length($text);
            if ($batch && (count($batch) >= $this->limit || ($this->name === 'google' && $length + $chars > 25000))) {
                array_push($translations, ...$this->batch($batch, $params));
                $length = 0;
                $batch = [];
            }
            $batch[] = $text;
            $length += $chars;
        }
        if ($batch) {
            array_push($translations, ...$this->batch($batch, $params));
        }

        return compact('translations');
    }

    private static function decode(string $text): string
    {
        return preg_replace_callback('/&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/i', static function ($m) {
            $entity = strtolower($m[1]);
            if ($entity[0] !== '#') {
                return html_entity_decode('&'.$entity.';', ENT_HTML5 | ENT_QUOTES, 'UTF-8');
            }

            return mb_chr(str_starts_with($entity, '#x') ? intval(substr($entity, 2), 16) : intval(substr($entity, 1)), 'UTF-8') ?: '';
        }, $text) ?? $text;
    }

    /** @param list<string> $protect
     * @return array{string,list<string>} */
    protected function mask(string $text, array $protect, bool $markup): array
    {
        $escape = static fn (string $v) => $markup ? $v : htmlspecialchars($v, ENT_NOQUOTES, 'UTF-8');
        $tokens = array_map($escape, array_unique(array_filter($protect, static fn (string $v) => $v !== '')));
        usort($tokens, static fn ($a, $b) => self::length($b) <=> self::length($a));
        $source = $escape($text);
        if (! $tokens) {
            return [$source, []];
        }
        $pattern = '~'.implode('|', array_map(static fn ($v) => preg_quote($v, '~'), $tokens)).'~u';
        $saved = [];
        $masked = preg_replace_callback($pattern, function ($m) use (&$saved, $markup) {
            $n = count($saved);
            $saved[] = $markup ? $m[0] : self::decode($m[0]);

            return $this->name === 'google' ? '<span translate="no">'.$n.'</span>' : "<x>$n</x>";
        }, $source);
        if ($masked === null) {
            throw new RuntimeException('Invalid translation placeholder pattern');
        }

        return [$masked, $saved];
    }

    /** @param list<string> $saved */
    protected function restore(string $text, array $saved, bool $markup): string
    {
        $source = $markup ? $text : self::decode($text);
        $pattern = $this->name === 'google' ? '~<span translate="no">(\s*)(\d+)(\s*)</span>~u' : '~<x>(\s*)(\d+)(\s*)</x>~u';

        return preg_replace_callback($pattern, static fn ($m) => isset($saved[(int) $m[2]]) ? $m[1].$saved[(int) $m[2]].$m[3] : $m[0], $source) ?? $source;
    }

    /** @param array<string,mixed>|null $payload
     * @return array<mixed> */
    protected function request(string $endpoint, string $path, ?array $payload = null): array
    {
        $opts = ['headers' => $this->headers(), 'timeout' => 60, 'allow_redirects' => false, 'http_errors' => false];
        if ($payload !== null) {
            $opts['json'] = $payload;
        }
        for ($attempt = 0; ; $attempt++) {
            try {
                $response = $this->http->request($payload === null ? 'GET' : 'POST', rtrim($this->base, '/').$path, $opts);
                $body = (string) $response->getBody();
            } catch (Throwable) {
                throw new RuntimeException('Translation request failed.');
            }
            $status = $response->getStatusCode();
            $retry = in_array($status, [429, 500, 502, 503, 504], true) || ($this->name === 'google' ? $status === 403 && preg_match('/rate ?limit/i', $body) : $status === 529);
            if (! $retry || $attempt === $this->retries) {
                break;
            }
            $after = $response->getHeaderLine('retry-after');
            sleep($this->name === 'deepl' && $after !== '' ? max(0, min(60, (int) $after)) : min(30, 2 ** $attempt));
        }
        $data = json_decode($body, true);
        if ($status < 200 || $status >= 300) {
            $google = $this->name === 'google';
            $label = $google ? 'Google Translate' : 'DeepL';
            $message = $google ? ($data['error']['message'] ?? null) : ($data['message'] ?? null);
            if (! is_string($message) || $message === '') {
                $message = json_last_error() !== JSON_ERROR_NONE && $body !== '' && self::length($body) < 200 ? $body : "HTTP $status";
            }
            if ($this->key !== '') {
                $message = str_replace($this->key, '[REDACTED]', $message);
            }
            throw new RuntimeException("$label $endpoint API error ($status): $message", $status);
        }
        if (! is_array($data)) {
            throw new RuntimeException('Invalid translation response.');
        }

        return $data;
    }
}
