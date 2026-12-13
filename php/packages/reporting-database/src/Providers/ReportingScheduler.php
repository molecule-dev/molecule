<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use RuntimeException;
use Throwable;

final class ReportingScheduler
{
    /** @return array<int,true> */
    public static function parseCronField(string $field, int $lo, int $hi): array
    {
        $out = [];
        foreach (explode(',', $field) as $part) {
            $segments = explode('/', $part);
            $rangeText = $segments[0];
            $stepText = $segments[1] ?? null;

            $step = 1;
            if ($stepText !== null) {
                if ($stepText === '' || ! ctype_digit($stepText) || (int) $stepText <= 0) {
                    throw new RuntimeException('Invalid cron step in field '.json_encode($field));
                }
                $step = (int) $stepText;
            }

            if ($rangeText === '*' || $rangeText === '') {
                $start = $lo;
                $end = $hi;
            } elseif (str_contains($rangeText, '-')) {
                $bounds = explode('-', $rangeText, 2);
                if (! self::isIntToken($bounds[0]) || ! self::isIntToken($bounds[1])) {
                    throw new RuntimeException('Invalid cron field '.json_encode($field));
                }
                $start = (int) $bounds[0];
                $end = (int) $bounds[1];
            } else {
                if (! self::isIntToken($rangeText)) {
                    throw new RuntimeException('Invalid cron field '.json_encode($field));
                }
                $start = (int) $rangeText;
                $end = $stepText !== null ? $hi : $start;
            }

            for ($v = $start; $v <= $end; $v += $step) {
                if ($v >= $lo && $v <= $hi) {
                    $out[$v] = true;
                }
            }
        }

        return $out;
    }

    public static function cronMatches(string $expr, DateTimeInterface $date): bool
    {
        $fields = preg_split('/\s+/', trim($expr));
        if (! is_array($fields) || count($fields) !== 5) {
            throw new RuntimeException('Unsupported cron expression (expected 5 fields): '.json_encode($expr));
        }
        [$minute, $hour, $dom, $month, $dow] = $fields;
        $utc = (new DateTimeImmutable('@'.$date->getTimestamp()))->setTimezone(new DateTimeZone('UTC'));

        $minuteMatch = isset(self::parseCronField($minute, 0, 59)[(int) $utc->format('i')]);
        $hourMatch = isset(self::parseCronField($hour, 0, 23)[(int) $utc->format('G')]);
        $monthMatch = isset(self::parseCronField($month, 1, 12)[(int) $utc->format('n')]);

        $domRestricted = $dom !== '*';
        $dowRestricted = $dow !== '*';
        $domMatch = isset(self::parseCronField($dom, 1, 31)[(int) $utc->format('j')]);
        $utcDow = (int) $utc->format('w');
        $dowSet = self::parseCronField($dow, 0, 7);
        $dowMatch = isset($dowSet[$utcDow]) || ($utcDow === 0 && isset($dowSet[7]));

        if ($domRestricted && $dowRestricted) {
            $dayMatch = $domMatch || $dowMatch;
        } elseif ($domRestricted) {
            $dayMatch = $domMatch;
        } elseif ($dowRestricted) {
            $dayMatch = $dowMatch;
        } else {
            $dayMatch = true;
        }

        return $minuteMatch && $hourMatch && $monthMatch && $dayMatch;
    }

    /** @param array{schedule:string,lastRunAt?:?string} $schedule */
    public static function isScheduleDue(array $schedule, DateTimeInterface $now): bool
    {
        if (! self::cronMatches($schedule['schedule'], $now)) {
            return false;
        }
        $lastRunAt = $schedule['lastRunAt'] ?? null;
        if (is_string($lastRunAt) && $lastRunAt !== '') {
            try {
                $last = new DateTimeImmutable($lastRunAt);
                if (intdiv($last->getTimestamp(), 60) === intdiv($now->getTimestamp(), 60)) {
                    return false;
                }
            } catch (Throwable) {
                // Ignore unparseable timestamp.
            }
        }

        return true;
    }

    private static function isIntToken(string $s): bool
    {
        return preg_match('/^-?\d+$/', $s) === 1;
    }
}
