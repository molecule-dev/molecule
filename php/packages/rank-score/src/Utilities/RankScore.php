<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use DateMalformedStringException;
use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use InvalidArgumentException;

/**
 * @phpstan-type Item array{ups:int, downs:int, createdAt:DateTimeInterface|string|float|int}
 * @phpstan-type Context array{now:DateTimeInterface|string|float|int, gravity?:float}
 */
final class RankScore
{
    public static function toEpochMs(DateTimeInterface|string|float|int $time): float|int
    {
        if (is_int($time) || is_float($time)) {
            if (! is_finite($time)) {
                $label = is_nan($time) ? 'NaN' : ($time > 0 ? 'Infinity' : '-Infinity');
                throw new InvalidArgumentException("rank-score: invalid timestamp: $label");
            }

            return $time;
        }
        if (is_string($time)) {
            if (trim($time) === '') {
                throw new InvalidArgumentException("rank-score: invalid timestamp: $time");
            }
            try {
                $time = new DateTimeImmutable($time, new DateTimeZone('UTC'));
            } catch (DateMalformedStringException $error) {
                throw new InvalidArgumentException("rank-score: invalid timestamp: $time", previous: $error);
            }
        }

        return $time->getTimestamp() * 1000 + (int) $time->format('v');
    }

    public static function sign(float $number): int
    {
        return $number <=> 0;
    }

    public static function hoursBetween(float $then, float $now): float
    {
        return ($now - $then) / 3_600_000;
    }

    /**
     * @param  Item  $item
     * @param  Context  $context
     */
    public static function rankScore(string $algorithm, array $item, array $context): float
    {
        return match ($algorithm) {
            'hn' => self::hnScore($item, $context),
            'reddit-hot' => self::redditHotScore($item, $context),
            'reddit-best' => self::redditBestScore($item),
            'reddit-controversial' => self::redditControversialScore($item),
            'recency' => self::recencyScore($item, $context),
            'score' => self::pureScore($item),
            default => throw new InvalidArgumentException("rank-score: unknown algorithm: $algorithm"),
        };
    }

    /**
     * @param  Item  $item
     * @param  Context  $context
     */
    public static function hnScore(array $item, array $context): float
    {
        return (max(0, self::pureScore($item)) - 1) / self::decay($item, $context);
    }

    /**
     * @param  Item  $item
     * @param  Context  $context
     */
    public static function redditHotScore(array $item, array $context): float
    {
        $score = self::pureScore($item);
        $age = (self::toEpochMs($context['now']) - self::toEpochMs($item['createdAt'])) / 1000;

        return self::sign($score) * log10(max(abs($score), 1)) - $age / 45_000;
    }

    /** @param Item $item */
    public static function redditBestScore(array $item): float
    {
        $n = $item['ups'] + $item['downs'];
        if ($n === 0) {
            return 0;
        }

        $z = 1.2815515655446;
        $p = $item['ups'] / $n;
        $left = $p + ($z * $z) / (2 * $n);
        $right = $z * sqrt(($p * (1 - $p) + ($z * $z) / (4 * $n)) / $n);

        return max(0, ($left - $right) / (1 + ($z * $z) / $n));
    }

    /** @param Item $item */
    public static function redditControversialScore(array $item): float
    {
        $up = $item['ups'];
        $down = $item['downs'];

        return min($up, $down) <= 0 ? 0 : ($up + $down) * (min($up, $down) / max($up, $down));
    }

    /**
     * @param  Item  $item
     * @param  Context  $context
     */
    public static function recencyScore(array $item, array $context): float
    {
        return 1 / self::decay($item, $context);
    }

    /** @param Item $item */
    public static function pureScore(array $item): int
    {
        return $item['ups'] - $item['downs'];
    }

    /**
     * @param  Item  $item
     * @param  Context  $context
     */
    private static function decay(array $item, array $context): float
    {
        $hours = self::hoursBetween(self::toEpochMs($item['createdAt']), self::toEpochMs($context['now']));

        return (max(0, $hours) + 2) ** ($context['gravity'] ?? 1.8);
    }
}
