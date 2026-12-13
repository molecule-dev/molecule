<?php

declare(strict_types=1);

namespace Molecule\AITools;

use InvalidArgumentException;
use RuntimeException;

final class Utilities
{
    private const string SECRET_KEYWORDS = 'SECRET|PASSWORD|PASSWD|PWD|TOKEN|API_KEY|APIKEY|PRIVATE_KEY|DATABASE_URL|REDIS_URL|AUTH(?!OR(?!IZ))|CREDENTIAL|ACCESS_KEY|SIGNING_KEY|ENCRYPTION_KEY|CONNECTION_STRING|SERVICE_ACCOUNT|DSN|SMTP_PASS|_KEY';

    /** @var list<string> */
    private const array NON_SECRET_VALUES = [
        'current-password',
        'new-password',
        'one-time-code',
        'webauthn',
        'password',
        'username',
    ];

    public static function shellQuote(string $value): string
    {
        return "'".str_replace("'", "'\\''", $value)."'";
    }

    public static function stripControlChars(string $value): string
    {
        return (string) preg_replace('/[\x00-\x08\x0B\x0C\x0E-\x1F]/', '', $value);
    }

    public static function redactSecrets(string $text): string
    {
        $out = (string) preg_replace('/^(.*(?:'.self::SECRET_KEYWORDS.')[A-Za-z0-9_]*)=(?![{<])(.+)$/im', '$1=[REDACTED]', $text);
        $out = self::redactJsonQuoted($out, '"');

        return self::redactJsonQuoted($out, "'");
    }

    public static function redactSecretsInCode(string $text): string
    {
        return (string) preg_replace('/^((?:export[ \t]+)?[A-Za-z0-9_]*(?:'.self::SECRET_KEYWORDS.')[A-Za-z0-9_]*)=(?![{<])(.+)$/im', '$1=[REDACTED]', $text);
    }

    public static function addedRedactionMask(string $next, string $previous): ?string
    {
        $pattern = '/\'\[REDACTED\]\'|"\[REDACTED\]"|=[ \t]*\[REDACTED\]/';
        $before = preg_match_all($pattern, $previous);
        $count = preg_match_all($pattern, $next, $matches);
        if ($count === false || $before === false || $count <= $before) {
            return null;
        }

        return $matches[0][$before] ?? $matches[0][0];
    }

    public static function resolveSafePath(string $projectRoot, string $path, bool $guard = true): string
    {
        $root = rtrim(str_replace('\\', '/', $projectRoot), '/');
        if ($root === '') {
            $root = '/';
        }
        $normalized = str_replace('\\', '/', $path);
        $raw = str_starts_with($normalized, '/') ? $normalized : $root.'/'.$normalized;
        $parts = [];
        foreach (explode('/', $raw) as $segment) {
            if ($segment === '' || $segment === '.') {
                continue;
            }
            if ($segment === '..') {
                array_pop($parts);
            } else {
                $parts[] = $segment;
            }
        }
        $resolved = '/'.implode('/', $parts);
        if ($guard && $resolved !== $root && ! str_starts_with($resolved, $root.'/')) {
            throw new ToolInputError("Path \"{$path}\" escapes project root.");
        }

        return $resolved;
    }

    private static function redactJsonQuoted(string $text, string $quote): string
    {
        $escaped = preg_quote($quote, '/');
        $pattern = '/((?<![\w@\/.-])[\'"]?(?:\w*(?:'.self::SECRET_KEYWORDS.')\w*)[\'"]?\s*[:=]\s*)'.$escaped.'(?:[^'.$escaped.'\\\\\n]|\\\\.)*(?:'.$escaped.'|(?=\n)|$)/i';

        return (string) preg_replace_callback($pattern, static function (array $match) use ($text, $quote): string {
            $full = $match[0][0];
            $offset = (int) $match[0][1];
            $prefix = $match[1][0];
            $value = substr($full, strlen($prefix));
            $inner = str_ends_with($value, $quote) ? substr($value, 1, -1) : substr($value, 1);
            $after = substr($text, $offset + strlen($full));
            if (preg_match('/^\s*\|/', $after) === 1) {
                return $full;
            }
            $before = substr($text, max(0, $offset - 16), min(16, $offset));
            if (preg_match('/\btype\s+$/', $before) === 1) {
                return $full;
            }
            if (preg_match('/^[\^~]?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/', $inner) === 1) {
                return $full;
            }
            if ($inner === '' || in_array(strtolower($inner), self::NON_SECRET_VALUES, true)) {
                return $full;
            }

            return $prefix.$quote.'[REDACTED]'.$quote;
        }, $text, -1, $count, PREG_OFFSET_CAPTURE);
    }

    public static function assertNonEmpty(string $value, string $label): void
    {
        if ($value === '') {
            throw new InvalidArgumentException("{$label} must not be empty.");
        }
    }

    public static function formatToolError(string $message): RuntimeException
    {
        return new RuntimeException($message);
    }
}
