<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use InvalidArgumentException;

final class RecurringSchedule
{
    private const DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];

    private static function date(mixed $value): ?DateTimeImmutable
    {
        $utc = new DateTimeZone('UTC');
        if ($value instanceof DateTimeInterface) {
            return DateTimeImmutable::createFromInterface($value)->setTimezone($utc);
        }
        if (! is_string($value) || ! preg_match('/\d{4}/', $value)) {
            return null;
        }
        try {
            return (new DateTimeImmutable($value, $utc))->setTimezone($utc);
        } catch (\Exception) {
            return null;
        }
    }

    public static function validateRule(mixed $rule): void
    {
        if (! is_array($rule)) {
            throw new InvalidArgumentException('RecurrenceRule must be an object');
        }
        if (! in_array($rule['frequency'] ?? null, ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'], true)) {
            throw new InvalidArgumentException('Invalid frequency: '.($rule['frequency'] ?? 'undefined'));
        }
        if (! is_string($rule['startDate'] ?? null) || ! self::date($rule['startDate'])) {
            throw new InvalidArgumentException('Invalid startDate: '.($rule['startDate'] ?? 'undefined'));
        }
        foreach (['interval', 'count'] as $name) {
            if (array_key_exists($name, $rule) && (! is_int($rule[$name]) || $rule[$name] < 1)) {
                throw new InvalidArgumentException("$name must be a positive integer, got ".($rule[$name] ?? 'null'));
            }
        }
        if (array_key_exists('until', $rule) && ! self::date($rule['until'])) {
            throw new InvalidArgumentException('Invalid until: '.($rule['until'] ?? 'null'));
        }
        foreach (['byDay', 'byMonthDay', 'byMonth'] as $key) {
            $values = $rule[$key] ?? [];
            foreach ($values as $value) {
                if ($key === 'byDay') {
                    if (! in_array($value, self::DAYS, true)) {
                        throw new InvalidArgumentException("Invalid byDay: $value");
                    }
                } elseif (! is_int($value) || ($key === 'byMonth' ? ($value < 1 || $value > 12) : ($value === 0 || abs($value) > 31))) {
                    throw new InvalidArgumentException("Invalid $key value: $value");
                }
            }
            if (count(array_unique($values)) !== count($values)) {
                throw new InvalidArgumentException("Duplicate $key values: ".implode(', ', $values));
            }
        }
    }

    /** @param array<string,mixed> $rule
     * @return \Generator<int,DateTimeImmutable> */
    private static function occurrences(array $rule): \Generator
    {
        $seed = self::date($rule['startDate']) ?? throw new InvalidArgumentException('Invalid startDate');
        $until = self::date($rule['until'] ?? null);
        $interval = $rule['interval'] ?? 1;
        $count = $rule['count'] ?? PHP_INT_MAX;
        $frequency = $rule['frequency'];
        $weekdays = array_flip($rule['byDay'] ?? []);
        $monthDays = ($rule['byMonthDay'] ?? []) ?: [(int) $seed->format('j')];
        $months = ($rule['byMonth'] ?? []) ?: [(int) $seed->format('n')];
        $anchor = $seed->modify('-'.((int) $seed->format('N') - 1).' days');
        $days = $weekdays ? array_keys(array_intersect(self::DAYS, array_keys($weekdays))) : [(int) $seed->format('N') - 1];
        for ($block = 0; $block < 100000; $block++) {
            $step = $block * $interval;
            $dates = [];
            if ($frequency === 'DAILY') {
                $dates[] = $seed->modify("+$step days");
            } elseif ($frequency === 'WEEKLY') {
                foreach ($days as $offset) {
                    $dates[] = $anchor->modify('+'.($step * 7 + $offset).' days');
                }
            } else {
                $monthly = $frequency === 'MONTHLY';
                $monthNumber = (int) $seed->format('n') - 1 + $step;
                $year = (int) $seed->format('Y') + ($monthly ? intdiv($monthNumber, 12) : $step);
                foreach ($monthly ? [($monthNumber % 12) + 1] : $months as $month) {
                    $first = $seed->setDate($year, $month, 1);
                    $last = (int) $first->format('t');
                    foreach ($monthDays as $number) {
                        $day = $number < 0 ? $last + $number + 1 : $number;
                        if ($day < 1 || $day > $last) {
                            continue;
                        }
                        $candidate = $first->setDate($year, $month, $day);
                        if ($weekdays && ! isset($weekdays[self::DAYS[(int) $candidate->format('N') - 1]])) {
                            continue;
                        }
                        $dates[] = $candidate;
                    }
                }
                sort($dates);
            }
            foreach ($dates as $date) {
                if ($date < $seed) {
                    continue;
                }
                if ($until !== null && $date > $until) {
                    return;
                }
                yield $date;
                if (--$count <= 0) {
                    return;
                }
            }
        }
    }

    /** @param array<string,mixed> $rule
     * @param array<string,mixed> $options */
    public static function nextOccurrence(array $rule, string|DateTimeInterface|null $after = null, array $options = []): ?string
    {
        self::validateRule($rule);
        $start = self::date($after ?? $rule['startDate']) ?? throw new InvalidArgumentException('after must be a valid ISO date string or Date');
        if (($options['maxOccurrences'] ?? 1000) < 1) {
            return null;
        }
        foreach (self::occurrences($rule) as $date) {
            if ($date >= $start) {
                return $date->format('Y-m-d\TH:i:s.v\Z');
            }
        }

        return null;
    }

    /** @param array<string,mixed> $rule
     * @param array<string,mixed> $window
     * @param array<string,mixed> $options
     * @return list<string> */
    public static function expandOccurrences(array $rule, array $window, array $options = []): array
    {
        self::validateRule($rule);
        $start = self::date($window['start'] ?? null);
        $end = self::date($window['end'] ?? null);
        if (! $start || ! $end) {
            throw new InvalidArgumentException('OccurrenceWindow.start and end must be valid ISO date strings');
        }
        if ($end <= $start) {
            return [];
        }
        $out = [];
        foreach (self::occurrences($rule) as $date) {
            if ($date >= $end) {
                break;
            }
            if ($date >= $start) {
                $out[] = $date->format('Y-m-d\TH:i:s.v\Z');
                if (count($out) >= ($options['maxOccurrences'] ?? 1000)) {
                    break;
                }
            }
        }

        return $out;
    }
}
