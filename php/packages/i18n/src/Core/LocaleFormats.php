<?php

declare(strict_types=1);

namespace Molecule\Core;

use DateTimeImmutable;
use DateTimeInterface;
use IntlDateFormatter;
use IntlDatePatternGenerator;
use MessageFormatter;
use NumberFormatter;
use ResourceBundle;

trait LocaleFormats
{
    private const UNITS = ['second' => 1000, 'minute' => 60000, 'hour' => 3600000, 'day' => 86400000, 'week' => 604800000, 'month' => 2592000000, 'quarter' => 7776000000, 'year' => 31536000000];

    public static function getPluralForm(float $count, string $locale): string
    {
        return MessageFormatter::formatMessage($locale, '{0, plural, zero {zero} one {one} two {two} few {few} many {many} other {other}}', [$count]) ?: 'other';
    }

    /** @param array<string,mixed>|null $options */
    public function formatNumber(float $value, ?array $options = null): string
    {
        if (! is_finite($value)) {
            return '';
        }
        $style = $options['style'] ?? 'decimal';
        $formatter = new NumberFormatter($this->locale, match ($style) {
            'currency' => NumberFormatter::CURRENCY,'percent' => NumberFormatter::PERCENT,default => NumberFormatter::DECIMAL
        });
        if ($style === 'currency') {
            if (empty($options['currency'])) {
                throw new \InvalidArgumentException('Currency code is required with currency style.');
            }
            $formatter->setTextAttribute(NumberFormatter::CURRENCY_CODE, strtoupper($options['currency']));
            if (($options['currencyDisplay'] ?? null) === 'code') {
                $formatter->setSymbol(NumberFormatter::CURRENCY_SYMBOL, strtoupper($options['currency']));
            }
        }
        $formatter->setAttribute(NumberFormatter::ROUNDING_MODE, NumberFormatter::ROUND_HALFUP);
        foreach (['minimumIntegerDigits' => NumberFormatter::MIN_INTEGER_DIGITS, 'minimumFractionDigits' => NumberFormatter::MIN_FRACTION_DIGITS, 'maximumFractionDigits' => NumberFormatter::MAX_FRACTION_DIGITS, 'useGrouping' => NumberFormatter::GROUPING_USED] as $key => $attr) {
            if (isset($options[$key])) {
                $formatter->setAttribute($attr, (int) $options[$key]);
            }
        }

        return (string) $formatter->format($value);
    }

    /** @param array<string,mixed>|null $options */
    public function formatDate(DateTimeInterface|float|string $value, ?array $options = null): string
    {
        try {
            if (is_string($value)) {
                if (trim($value) === '') {
                    return 'Invalid Date';
                }
                $value = new DateTimeImmutable($value, new \DateTimeZone('UTC'));
            }
            $time = $value instanceof DateTimeInterface ? (float) $value->format('U.u') : $value / 1000;
            if (! is_finite($time) || abs($time) > 8640000000000) {
                return 'Invalid Date';
            }
            if (! empty($options['relative'])) {
                return $this->formatRelativeTime($time * 1000);
            }
            $styles = ['short' => IntlDateFormatter::SHORT, 'medium' => IntlDateFormatter::MEDIUM, 'long' => IntlDateFormatter::LONG, 'full' => IntlDateFormatter::FULL];
            $date = $styles[$options['dateStyle'] ?? ''] ?? IntlDateFormatter::NONE;
            $clock = $styles[$options['timeStyle'] ?? ''] ?? IntlDateFormatter::NONE;
            $pattern = $date === IntlDateFormatter::NONE && $clock === IntlDateFormatter::NONE ? IntlDatePatternGenerator::create($this->locale)?->getBestPattern('yMd') : null;
            $formatter = new IntlDateFormatter($this->locale, $date, $clock, 'UTC', null, $pattern ?: null);

            return str_replace("\u{202f}", ' ', (string) $formatter->format($time));
        } catch (\Exception) {
            return 'Invalid Date';
        }
    }

    /** @param array{unit?:string}|null $options */
    public function formatRelativeTime(DateTimeInterface|float $value, ?array $options = null): string
    {
        $time = $value instanceof DateTimeInterface ? (float) $value->format('U.u') * 1000 : $value;
        if (! is_finite($time)) {
            return 'Invalid Date';
        }
        $diff = $time - ($this->nowMs ? ($this->nowMs)() : floor(microtime(true) * 1000));
        $unit = rtrim($options['unit'] ?? '', 's');
        if ($unit === '') {
            if (! $this->simple) {
                $diff = floor($diff / 1000 + 0.5) * 1000;
            }
            $unit = match (true) {
                abs($diff) < 60000 => 'second',abs($diff) < 3600000 => 'minute',abs($diff) < 86400000 => 'hour',abs($diff) < 2592000000 => 'day',abs($diff) < 31536000000 => 'month',default => 'year'
            };
        }
        if (! isset(self::UNITS[$unit])) {
            throw new \InvalidArgumentException('Invalid time unit.');
        }
        $n = (int) floor($diff / self::UNITS[$unit] + 0.5);
        $bundle = ResourceBundle::create($this->locale, null);
        $fields = $bundle['fields'][$unit] ?? ResourceBundle::create('root', null)['fields'][$unit] ?? throw new \RuntimeException('Missing time unit');
        $label = $fields['relative'][(string) $n] ?? null;
        if (is_string($label)) {
            return $label;
        }
        $forms = $fields['relativeTime'][$diff < 0 ? 'past' : 'future'];
        $plural = self::getPluralForm(abs($n), $this->locale);

        return str_replace('{0}', $this->formatNumber(abs($n)), $forms[$plural] ?? $forms['other']);
    }

    /** @param list<string> $values
     * @param array{type?:string}|null $options */
    public function formatList(array $values, ?array $options = null): string
    {
        $count = count($values);
        if ($count < 2) {
            return $values[0] ?? '';
        }
        $kind = match ($options['type'] ?? 'conjunction') {
            'disjunction' => 'or','unit' => 'unit',default => 'standard'
        };
        $patterns = ResourceBundle::create($this->locale, null)['listPattern'][$kind] ?? [];
        $result = $values[0];
        for ($i = 1; $i < $count; $i++) {
            $key = match (true) {
                $count === 2 => '2',$i === 1 => 'start',$i === $count - 1 => 'end',default => 'middle'
            };
            $result = strtr($patterns[$key] ?? ResourceBundle::create('root', null)['listPattern'][$kind][$key] ?? '{0}, {1}', ['{0}' => $result, '{1}' => $values[$i]]);
        }

        return $result;
    }
}
