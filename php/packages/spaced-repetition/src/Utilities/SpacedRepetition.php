<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use DateTimeImmutable;
use DateTimeZone;

/** @phpstan-type State array{ease_factor:float, interval_days:int, repetitions:int, lapses:int, next_review:string} */
final class SpacedRepetition
{
    public const float DEFAULT_EASE_FACTOR = 2.5;

    public const float MIN_EASE_FACTOR = 1.3;

    /** @return State */
    public static function initialSm2State(DateTimeImmutable $now = new DateTimeImmutable): array
    {
        return [
            'ease_factor' => self::DEFAULT_EASE_FACTOR,
            'interval_days' => 0,
            'repetitions' => 0,
            'lapses' => 0,
            'next_review' => self::due($now, 0),
        ];
    }

    /**
     * @param  State  $state
     * @param  int<0,5>  $quality
     * @return State
     */
    public static function reviewSm2(array $state, int $quality, DateTimeImmutable $now = new DateTimeImmutable): array
    {
        $miss = 5 - $quality;
        $ease = max(self::MIN_EASE_FACTOR, $state['ease_factor'] + (0.1 - $miss * (0.08 + $miss * 0.02)));
        $repetitions = $quality < 3 ? 0 : $state['repetitions'] + 1;
        $interval = match ($repetitions) {
            0, 1 => 1,
            2 => 6,
            default => (int) floor($state['interval_days'] * $ease + 0.5),
        };

        return [
            'ease_factor' => $ease,
            'interval_days' => $interval,
            'repetitions' => $repetitions,
            'lapses' => $state['lapses'] + ($quality < 3 ? 1 : 0),
            'next_review' => self::due($now, $interval),
        ];
    }

    private static function due(DateTimeImmutable $now, int $days): string
    {
        // UTC arithmetic preserves exact 24-hour intervals through daylight-saving changes.
        return $now->setTimezone(new DateTimeZone('UTC'))->modify("+$days days")->format('Y-m-d\TH:i:s.v\Z');
    }
}
