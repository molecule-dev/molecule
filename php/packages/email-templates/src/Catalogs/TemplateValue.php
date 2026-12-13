<?php

declare(strict_types=1);

namespace Molecule\Catalogs;

use DateTimeInterface;
use RuntimeException;

/** Write each reader-provided value once, with escaping for its position in the template. */
final class TemplateValue
{
    private const array CODE_ELEMENTS = ['script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext'];

    private const array ADDRESS_ATTRIBUTES = ['href', 'src', 'action', 'formaction', 'poster', 'background', 'cite', 'longdesc', 'usemap', 'data', 'srcset', 'ping', 'xlink:href'];

    /** @param list<mixed> $values */
    public static function fill(string $template, array $values, bool $html): string
    {
        $text = preg_replace('/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/u', '', $template) ?? throw new RuntimeException(preg_last_error_msg());

        return preg_replace_callback('/xMoleculeValue(\d+)Endx/', static function (array $match) use ($text, $values, $html): string {
            $value = self::show($values[(int) $match[1][0]] ?? null);

            return $html ? self::inHtml($value, substr($text, 0, $match[0][1])) : $value;
        }, $text, flags: PREG_OFFSET_CAPTURE) ?? throw new RuntimeException(preg_last_error_msg());
    }

    private static function show(mixed $value): string
    {
        return match (true) {
            $value === null => '',
            $value instanceof DateTimeInterface => $value->format('n/j/Y'),
            is_string($value) => $value,
            default => json_encode($value, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES),
        };
    }

    private static function escape(string $value): string
    {
        return str_replace('&#039;', '&#39;', htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8'));
    }

    private static function inHtml(string $value, string $before): string
    {
        $open = strrpos($before, '<');
        if ($open === false) {
            return self::escape($value);
        }
        $tag = substr($before, $open);
        if (preg_match('~^<(?:[^>"\']|"[^"]*"|\'[^\']*\')*>~', $tag)) {
            if (preg_match('~^<\s*([a-z][a-z0-9:-]*)~i', $tag, $match) && in_array(strtolower($match[1]), self::CODE_ELEMENTS, true)) {
                return '';
            }

            return self::escape($value);
        }
        $quoted = preg_match('~([^\s"\'>/=]+)\s*=\s*(["\'])((?:(?!\2).)*)$~sD', $tag, $match);
        if (! $quoted && ! preg_match('~([^\s"\'>/=]+)\s*=\s*()([^\s>]*)$~D', $tag, $match)) {
            return '';
        }
        if ($match[3] === '' && in_array(strtolower($match[1]), self::ADDRESS_ATTRIBUTES, true)) {
            $compact = preg_replace('/[\x00-\x20]/', '', $value) ?? throw new RuntimeException(preg_last_error_msg());
            if (preg_match('/^([a-z][a-z0-9+.\-]*):/i', $compact, $scheme)
                && ! in_array(strtolower($scheme[1]), ['http', 'https', 'mailto', 'tel'], true)) {
                return '#';
            }
        }
        $escaped = self::escape($value);

        return $quoted ? $escaped : (preg_replace_callback('/[\s`=]/u', static fn (array $m): string => '&#'.mb_ord($m[0]).';', $escaped) ?? throw new RuntimeException(preg_last_error_msg()));
    }
}
