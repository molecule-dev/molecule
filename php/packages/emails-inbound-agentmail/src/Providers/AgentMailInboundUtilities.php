<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeZone;
use JsonException;
use stdClass;
use Throwable;

final class AgentMailInboundUtilities
{
    public const int DEFAULT_REPLAY_WINDOW_SECONDS = 300;

    public const string DEFAULT_BASE_URL = 'https://api.agentmail.to';

    public const string WEBHOOK_SECRET_PREFIX = 'whsec_';

    public const string SIGNATURE_VERSION = 'v1';

    public const int API_REQUEST_TIMEOUT_MS = 15_000;

    public const int ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 60_000;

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

    public static function isRecord(mixed $value): bool
    {
        if ($value instanceof stdClass) {
            return true;
        }

        return is_array($value) && ($value === [] || ! array_is_list($value));
    }

    /**
     * Parses a JSON string or returns an already-parsed array/object.
     *
     * @param  string|array<mixed>  $body
     *
     * @throws JsonException
     */
    public static function parseJsonBody(string|array $body): mixed
    {
        if (is_string($body)) {
            return json_decode($body, true, 512, JSON_THROW_ON_ERROR);
        }

        return $body;
    }

    public static function decodeWebhookSecret(string $secret): string
    {
        $trimmed = trim($secret);
        $encoded = str_starts_with($trimmed, self::WEBHOOK_SECRET_PREFIX)
            ? substr($trimmed, strlen(self::WEBHOOK_SECRET_PREFIX))
            : $trimmed;
        if ($encoded === '') {
            return '';
        }

        return base64_decode(strtr($encoded, '-_', '+/'), false);
    }

    public static function buildSignedContent(string $id, string $timestamp, string $body): string
    {
        return $id.'.'.$timestamp.'.'.$body;
    }

    /**
     * @return list<string>
     */
    public static function parseSignatureHeader(?string $value): array
    {
        if ($value === null || $value === '') {
            return [];
        }

        $parts = preg_split('/\s+/u', $value);
        if (! is_array($parts)) {
            return [];
        }

        $out = [];
        foreach ($parts as $entry) {
            $separator = strpos($entry, ',');
            if ($separator === false || $separator <= 0) {
                continue;
            }
            $version = substr($entry, 0, $separator);
            $signature = substr($entry, $separator + 1);
            if ($version === self::SIGNATURE_VERSION && $signature !== '') {
                $out[] = $signature;
            }
        }

        return $out;
    }

    public static function safeEqualBase64(string $a, string $b): bool
    {
        $left = base64_decode(strtr($a, '-_', '+/'), false);
        $right = base64_decode(strtr($b, '-_', '+/'), false);
        if ($left === '' || strlen($left) !== strlen($right)) {
            return false;
        }

        return hash_equals($left, $right);
    }

    /**
     * @return list<string>
     */
    public static function normalizeAddressList(mixed $value): array
    {
        $raw = is_array($value) && array_is_list($value) ? $value : [$value];
        $out = [];
        foreach ($raw as $entry) {
            if (! is_string($entry)) {
                continue;
            }
            $trimmed = trim($entry);
            if ($trimmed !== '') {
                $out[] = $trimmed;
            }
        }

        return $out;
    }

    /**
     * @return array<string,string|list<string>>
     */
    public static function lowercaseHeaderMap(mixed $value): array
    {
        $out = [];
        if (! is_array($value) || ($value !== [] && array_is_list($value))) {
            return $out;
        }

        foreach ($value as $nameRaw => $valueRaw) {
            $values = [];
            if (is_array($valueRaw) && array_is_list($valueRaw)) {
                foreach ($valueRaw as $v) {
                    if (is_string($v)) {
                        $values[] = $v;
                    }
                }
            } elseif (is_string($valueRaw)) {
                $values[] = $valueRaw;
            }

            $name = strtolower((string) $nameRaw);
            foreach ($values as $entry) {
                if (! array_key_exists($name, $out)) {
                    $out[$name] = $entry;
                } elseif (is_array($out[$name])) {
                    $out[$name][] = $entry;
                } else {
                    $out[$name] = [$out[$name], $entry];
                }
            }
        }

        return $out;
    }

    public static function unwrapMessageId(mixed $value): ?string
    {
        if (! is_string($value)) {
            return null;
        }
        $trimmed = trim($value);
        if ($trimmed === '') {
            return null;
        }

        return preg_replace('/^<|>$/u', '', $trimmed) ?? $trimmed;
    }

    public static function parseTimestamp(mixed $value): ?DateTimeImmutable
    {
        if (! is_string($value) || $value === '' || preg_match('/\d/', $value) !== 1) {
            return null;
        }

        try {
            return (new DateTimeImmutable($value))->setTimezone(new DateTimeZone('UTC'));
        } catch (Throwable) {
            return null;
        }
    }

    public static function parseRetryAfterSeconds(?string $value, ?int $nowMs = null): ?int
    {
        if ($value === null || $value === '') {
            return null;
        }
        $trimmed = trim($value);
        if (preg_match('/^\d+$/u', $trimmed) === 1) {
            return (int) $trimmed;
        }
        if (preg_match('/\d/', $trimmed) !== 1) {
            return null;
        }
        $at = strtotime($trimmed);
        if ($at === false) {
            return null;
        }
        $nowSeconds = $nowMs !== null ? $nowMs / 1000.0 : microtime(true);

        return (int) max(0, ceil($at - $nowSeconds));
    }

    public static function encodeUriComponent(string $value): string
    {
        return strtr(rawurlencode($value), [
            '%21' => '!',
            '%27' => "'",
            '%28' => '(',
            '%29' => ')',
            '%2A' => '*',
        ]);
    }
}
