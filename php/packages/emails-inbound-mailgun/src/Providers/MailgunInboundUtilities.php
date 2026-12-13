<?php

declare(strict_types=1);

namespace Molecule\Providers;

use JsonException;

final class MailgunInboundUtilities
{
    public const int DEFAULT_REPLAY_WINDOW_SECONDS = 300;

    /**
     * @param  string|list<string>|null  $value
     */
    public static function headerToString(string|array|null $value): ?string
    {
        if ($value === null) {
            return null;
        }

        return is_array($value) ? implode(', ', $value) : $value;
    }

    /**
     * @param  array<string,string|list<string>|null>  $headers
     */
    public static function getHeader(array $headers, string $name): ?string
    {
        $target = strtolower($name);
        foreach ($headers as $key => $value) {
            if (strtolower((string) $key) === $target) {
                return self::headerToString($value);
            }
        }

        return null;
    }

    public static function bodyToString(string $body): string
    {
        return $body;
    }

    /**
     * Parses an `application/x-www-form-urlencoded` string or pre-parsed array
     * into a flat string map, preserving the first occurrence of duplicate keys
     * (matching WHATWG URLSearchParams semantics).
     *
     * @param  string|array<mixed>  $body
     * @return array<string,string>
     */
    public static function parseFormBody(string|array $body): array
    {
        if (is_string($body)) {
            $raw = str_starts_with($body, '?') ? substr($body, 1) : $body;
            if ($raw === '') {
                return [];
            }
            $out = [];
            foreach (explode('&', $raw) as $pair) {
                if ($pair === '') {
                    continue;
                }
                $eq = strpos($pair, '=');
                if ($eq === false) {
                    $key = urldecode($pair);
                    $value = '';
                } else {
                    $key = urldecode(substr($pair, 0, $eq));
                    $value = urldecode(substr($pair, $eq + 1));
                }
                if (! array_key_exists($key, $out)) {
                    $out[$key] = $value;
                }
            }

            return $out;
        }

        $out = [];
        foreach ($body as $key => $value) {
            if ($value === null) {
                continue;
            }
            $strKey = (string) $key;
            if (is_string($value)) {
                $out[$strKey] = $value;
            } elseif (is_bool($value)) {
                $out[$strKey] = $value ? 'true' : 'false';
            } elseif (is_scalar($value)) {
                $out[$strKey] = (string) $value;
            } else {
                $encoded = json_encode($value);
                $out[$strKey] = is_string($encoded) ? $encoded : '';
            }
        }

        return $out;
    }

    /**
     * Splits a comma-separated RFC 5322 address list while respecting quoted
     * display names and angle brackets.
     *
     * @return list<string>
     */
    public static function splitAddressList(?string $value): array
    {
        if ($value === null || $value === '') {
            return [];
        }

        $out = [];
        $depth = 0;
        $inQuotes = false;
        $current = '';
        $len = strlen($value);

        for ($i = 0; $i < $len; $i += 1) {
            $ch = $value[$i];
            if ($ch === '"' && ($i === 0 || $value[$i - 1] !== '\\')) {
                $inQuotes = ! $inQuotes;
                $current .= $ch;

                continue;
            }
            if (! $inQuotes) {
                if ($ch === '<') {
                    $depth += 1;
                } elseif ($ch === '>') {
                    $depth = max(0, $depth - 1);
                } elseif ($ch === ',' && $depth === 0) {
                    $trimmed = trim($current);
                    if ($trimmed !== '') {
                        $out[] = $trimmed;
                    }
                    $current = '';

                    continue;
                }
            }
            $current .= $ch;
        }

        $trimmed = trim($current);
        if ($trimmed !== '') {
            $out[] = $trimmed;
        }

        return $out;
    }

    /**
     * @return list<string>
     */
    public static function splitReferences(?string $value): array
    {
        if ($value === null || $value === '') {
            return [];
        }

        $parts = preg_split('/\s+/u', $value);
        if (! is_array($parts)) {
            return [];
        }

        $out = [];
        foreach ($parts as $token) {
            $trimmed = trim($token);
            if ($trimmed !== '') {
                $out[] = $trimmed;
            }
        }

        return $out;
    }

    /**
     * @return array<string,string|list<string>>
     */
    public static function parseMailgunMessageHeaders(?string $raw): array
    {
        if ($raw === null || $raw === '') {
            return [];
        }

        try {
            $parsed = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            return [];
        }

        if (! is_array($parsed) || ! array_is_list($parsed)) {
            return [];
        }

        $out = [];
        foreach ($parsed as $entry) {
            if (! is_array($entry) || ! array_is_list($entry) || count($entry) < 2) {
                continue;
            }
            $nameRaw = $entry[0];
            $valueRaw = $entry[1];
            if (! is_string($nameRaw) || ! is_string($valueRaw)) {
                continue;
            }
            $name = strtolower($nameRaw);
            if (! array_key_exists($name, $out)) {
                $out[$name] = $valueRaw;
            } elseif (is_array($out[$name])) {
                $out[$name][] = $valueRaw;
            } else {
                $out[$name] = [$out[$name], $valueRaw];
            }
        }

        return $out;
    }

    public static function unwrapMessageId(?string $value): ?string
    {
        if ($value === null || $value === '') {
            return null;
        }
        $trimmed = trim($value);
        if ($trimmed === '') {
            return null;
        }

        return preg_replace('/^<|>$/u', '', $trimmed) ?? $trimmed;
    }
}
