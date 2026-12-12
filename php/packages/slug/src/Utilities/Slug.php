<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Illuminate\Database\ConnectionInterface;
use Normalizer;
use RuntimeException;

/** @phpstan-type Options array{separator?:string,maxLength?:int,maxNumbered?:int,alwaysSuffix?:bool,fallback?:string,excludeId?:string} */
final readonly class Slug
{
    private const array FOLDS = ['ß' => 'ss', 'æ' => 'ae', 'œ' => 'oe', 'ø' => 'o', 'đ' => 'd', 'ð' => 'd', 'þ' => 'th', 'ł' => 'l', 'ı' => 'i'];

    public function __construct(private ConnectionInterface $store) {}

    /** @param Options $options */
    public static function slugify(string $text, array $options = []): string
    {
        $separator = $options['separator'] ?? '-';
        $max = $options['maxLength'] ?? 80;
        $normalized = Normalizer::normalize($text, Normalizer::FORM_KD);
        if ($normalized === false) {
            throw new RuntimeException('Invalid UTF-8 slug input');
        }
        $folded = strtr(mb_strtolower(preg_replace('/\p{M}+/u', '', $normalized) ?? throw new RuntimeException(preg_last_error_msg())), self::FOLDS);
        $words = preg_split('/[^a-z0-9]+/', $folded, flags: PREG_SPLIT_NO_EMPTY);
        if ($words === false) {
            throw new RuntimeException(preg_last_error_msg());
        }
        if ($separator === '') {
            return '';
        }
        $slug = implode($separator, $words);
        // JavaScript measures the cut and word boundary in UTF-16 code units.
        $units = mb_convert_encoding($slug, 'UTF-16LE', 'UTF-8');
        if (strlen($units) > 2 * $max) {
            $cut = substr($units, 0, 2 * $max);
            $boundary = strrpos($cut, mb_convert_encoding($separator, 'UTF-16LE', 'UTF-8'));
            if ($boundary !== false && $boundary >= $max) {
                $cut = substr($cut, 0, $boundary);
            }
            $slug = mb_convert_encoding($cut, 'UTF-8', 'UTF-16LE');
        }

        return str_ends_with($slug, $separator) ? substr($slug, 0, -strlen($separator)) : $slug;
    }

    /**
     * @param  callable(string):bool  $isTaken
     * @param  Options  $options
     */
    public static function uniqueSlug(string $text, callable $isTaken, array $options = []): string
    {
        $base = self::slugify($text, $options);
        if ($base === '') {
            $base = ! isset($options['fallback']) || $options['fallback'] === '' ? 'item' : $options['fallback'];
        }
        $prefix = $base.($options['separator'] ?? '-');
        if ($options['alwaysSuffix'] ?? false) {
            for ($n = 0; $n < 5; $n++) {
                $candidate = $prefix.self::suffix();
                if (! $isTaken($candidate)) {
                    return $candidate;
                }
            }
        } else {
            if (! $isTaken($base)) {
                return $base;
            }
            for ($n = 2; $n <= ($options['maxNumbered'] ?? 20); $n++) {
                if (! $isTaken($prefix.$n)) {
                    return $prefix.$n;
                }
            }
        }
        for ($n = 0; $n < 10; $n++) {
            $candidate = $prefix.self::suffix().self::suffix();
            if (! $isTaken($candidate)) {
                return $candidate;
            }
        }

        throw new RuntimeException('No free slug for "'.$base.'": every candidate was reported taken');
    }

    /** @param Options $options */
    public function uniqueSlugInTable(string $table, string $column, string $text, array $options = []): string
    {
        return self::uniqueSlug($text, function (string $candidate) use ($table, $column, $options): bool {
            $row = $this->store->table($table)->where($column, '=', $candidate)->first();

            return $row !== null && (! isset($options['excludeId']) || $row->id !== $options['excludeId']);
        }, $options);
    }

    private static function suffix(): string
    {
        return str_pad(base_convert((string) random_int(0, 36 ** 6 - 1), 10, 36), 6, '0', STR_PAD_LEFT);
    }
}
