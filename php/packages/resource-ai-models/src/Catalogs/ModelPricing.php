<?php

declare(strict_types=1);

namespace Molecule\Catalogs;

use DateTimeImmutable;
use DateTimeZone;

/** @phpstan-import-type Model from Models */
final class ModelPricing
{
    private const array RATES = ['inputPricePerMTok', 'outputPricePerMTok', 'cacheReadPricePerMTok', 'cacheWritePricePerMTok'];

    /** @param Model|null $model */
    public static function effectiveModelRegion(?array $model, ?string $requested = null): string
    {
        $regions = $model['regions'] ?? ['us'];

        return $requested !== null && in_array($requested, $regions, true) ? $requested : ($regions[0] ?? 'us');
    }

    /**
     * @param  Model  $model
     * @return Model
     */
    public static function withEffectivePricing(array $model, DateTimeImmutable $at = new DateTimeImmutable): array
    {
        $scheduled = $model['scheduledPricing'] ?? null;
        unset($model['scheduledPricing']);
        if ($scheduled !== null) {
            $start = strtotime($scheduled['effectiveFrom']);
            if ($start !== false && $at->getTimestamp() >= $start) {
                foreach ([...self::RATES, 'peakPricing', 'longContextPricing'] as $key) {
                    $model[$key] = $scheduled[$key] ?? $model[$key] ?? null;
                    if ($model[$key] === null) {
                        unset($model[$key]);
                    }
                }
            }
        }

        return $model;
    }

    /**
     * @param  Model  $model
     * @return array<string,int|float>
     */
    public static function modelRegionRates(array $model, ?string $requested = null, DateTimeImmutable $at = new DateTimeImmutable, ?int $promptTokens = null): array
    {
        $region = self::effectiveModelRegion($model, $requested);
        $rates = $model['regionPricing'][$region] ?? null;
        if ($rates === null) {
            $rates = self::withEffectivePricing($model, $at);
            $band = $rates['longContextPricing'] ?? null;
            if ($band !== null && $promptTokens !== null && $promptTokens > $band['aboveInputTokens']) {
                $rates = $band;
            }
        }

        return [
            'inputPricePerMTok' => $rates['inputPricePerMTok'],
            'outputPricePerMTok' => $rates['outputPricePerMTok'],
            'cacheReadPricePerMTok' => $rates['cacheReadPricePerMTok'] ?? $rates['inputPricePerMTok'],
            'cacheWritePricePerMTok' => $rates['cacheWritePricePerMTok'] ?? $rates['inputPricePerMTok'],
        ];
    }

    /** @param Model|null $model */
    public static function priceMultiplierAt(?array $model, DateTimeImmutable $at, ?string $requested = null): int|float
    {
        if ($model === null || isset($model['regionPricing'][self::effectiveModelRegion($model, $requested)])) {
            return 1;
        }
        $peak = self::withEffectivePricing($model, $at)['peakPricing'] ?? null;
        $utc = $at->setTimezone(new DateTimeZone('UTC'));
        $minute = (int) $utc->format('G') * 60 + (int) $utc->format('i');
        foreach ($peak['windows'] ?? [] as $window) {
            $start = $window['startMinuteUtc'];
            $end = $window['endMinuteUtc'];
            $wraps = $start > $end;
            $active = $wraps ? ($minute >= $start || $minute < $end) : ($minute >= $start && $minute < $end);
            if (! $active) {
                continue;
            }

            // After midnight the day filters still refer to the start of this window.
            $day = $wraps && $minute < $end ? $utc->modify('-1 day') : $utc;
            $weekdays = $window['daysOfWeekUtc'] ?? [];
            if ($weekdays && ! in_array((int) $day->format('w'), $weekdays, true)) {
                continue;
            }
            if (! in_array($day->format('Y-m-d'), $peak['excludedDatesUtc'] ?? [], true)) {
                return $peak['multiplier'];
            }
        }

        return 1;
    }
}
