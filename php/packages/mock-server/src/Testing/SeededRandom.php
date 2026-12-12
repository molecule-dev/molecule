<?php

declare(strict_types=1);

namespace Molecule\Testing;

use DateTimeImmutable;
use DateTimeZone;

/**
 * Deterministic Mulberry32 PRNG and fixture helper utilities matching `@molecule/api-mock-server`.
 */
final class SeededRandom
{
    public const string FIXTURE_NOW = '2026-04-01T12:00:00.000Z';

    /** @return callable():float */
    public static function createSeededRandom(int $seed): callable
    {
        $s = self::toInt32($seed);

        return static function () use (&$s): float {
            $s = self::toInt32($s + 0x6D2B79F5);
            $t = self::imul($s ^ self::ushr($s, 15), 1 | $s);
            $t = self::toInt32(self::toInt32($t + self::imul($t ^ self::ushr($t, 7), 61 | $t)) ^ $t);

            return self::toUint32($t ^ self::ushr($t, 14)) / 4294967296.0;
        };
    }

    public static function seedFromPath(string $appType, string $path): int
    {
        $str = "{$appType}:{$path}";
        $utf16 = mb_convert_encoding($str, 'UTF-16BE', 'UTF-8');
        $hash = 0;
        $byteLen = strlen($utf16);
        for ($i = 0; $i < $byteLen; $i += 2) {
            $codeUnit = (ord($utf16[$i]) << 8) | ord($utf16[$i + 1]);
            $hash = self::toInt32(self::toInt32($hash << 5) - $hash + $codeUnit);
        }

        return self::toUint32($hash);
    }

    /**
     * @template T
     *
     * @param  callable():float  $rng
     * @param  non-empty-list<T>  $arr
     * @return T
     */
    public static function pick(callable $rng, array $arr): mixed
    {
        $idx = (int) floor($rng() * count($arr));

        return $arr[$idx];
    }

    /** @param callable():float $rng */
    public static function randomInt(callable $rng, int $min, int $max): int
    {
        return (int) floor($rng() * ($max - $min + 1)) + $min;
    }

    /** @param callable():float $rng */
    public static function randomDollars(callable $rng, float $min, float $max): float
    {
        return round(($rng() * ($max - $min) + $min) * 100.0) / 100.0;
    }

    /** @param callable():float $rng */
    public static function recentDate(callable $rng, int $daysBack = 90): string
    {
        $days = (int) floor($rng() * $daysBack);
        $base = new DateTimeImmutable(self::FIXTURE_NOW, new DateTimeZone('UTC'));
        $ts = $base->getTimestamp() - ($days * 86400);

        return (new DateTimeImmutable('@'.$ts))->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
    }

    /** @param callable():float $rng */
    public static function futureDate(callable $rng, int $daysAhead = 365): string
    {
        $days = (int) floor($rng() * $daysAhead);
        $base = new DateTimeImmutable(self::FIXTURE_NOW, new DateTimeZone('UTC'));
        $ts = $base->getTimestamp() + ($days * 86400);

        return (new DateTimeImmutable('@'.$ts))->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
    }

    /** @param callable():float $rng */
    public static function seededUUID(callable $rng): string
    {
        $hex = static function (int $n) use ($rng): string {
            $result = '';
            for ($i = 0; $i < $n; $i++) {
                $result .= dechex((int) floor($rng() * 16));
            }

            return $result;
        };

        return $hex(8).'-'.$hex(4).'-4'.$hex(3).'-'.$hex(1).$hex(3).'-'.$hex(12);
    }

    private static function toInt32(int $n): int
    {
        $n &= 0xFFFFFFFF;

        return $n >= 0x80000000 ? $n - 0x100000000 : $n;
    }

    private static function toUint32(int $n): int
    {
        return $n & 0xFFFFFFFF;
    }

    private static function ushr(int $n, int $bits): int
    {
        return self::toUint32($n) >> $bits;
    }

    private static function imul(int $a, int $b): int
    {
        return self::toInt32(self::toInt32($a) * self::toInt32($b));
    }
}
