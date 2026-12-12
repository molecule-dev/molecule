<?php

declare(strict_types=1);

namespace Molecule\Testing;

/**
 * Serialized Zod schema walker for deterministic fixture record generation.
 */
final class ZodWalker
{
    /**
     * @param  array<string,mixed>  $schema
     * @param  callable():float  $rng
     */
    public static function walkSchema(array $schema, string $fieldName, callable $rng, int $index): mixed
    {
        $type = (string) ($schema['type'] ?? '');

        return match ($type) {
            'ZodObject' => self::walkObject($schema, $rng, $index),
            'ZodArray' => self::walkArray($schema, $fieldName, $rng, $index),
            'ZodString' => self::walkString($fieldName, $rng, $index),
            'ZodNumber' => self::walkNumber($schema, $fieldName, $rng, $index),
            'ZodBoolean' => $rng() > 0.5,
            'ZodEnum' => self::walkEnum($schema, $rng),
            'ZodOptional', 'ZodNullable' => is_array($schema['innerType'] ?? null)
                ? self::walkSchema($schema['innerType'], $fieldName, $rng, $index)
                : null,
            'ZodDefault' => array_key_exists('defaultValue', $schema)
                ? $schema['defaultValue']
                : (is_array($schema['innerType'] ?? null) ? self::walkSchema($schema['innerType'], $fieldName, $rng, $index) : null),
            'ZodUnion' => is_array($schema['innerType'] ?? null)
                ? self::walkSchema($schema['innerType'], $fieldName, $rng, $index)
                : null,
            'ZodLiteral' => $schema['defaultValue'] ?? null,
            'ZodUnknown', 'ZodAny' => null,
            default => (static function () use ($fieldName, $rng, $index): mixed {
                $s = SemanticGenerator::applySemanticRules($fieldName, $rng, $index);

                return $s['matched'] ? $s['value'] : "mock-{$fieldName}";
            })(),
        };
    }

    /**
     * @param  array<string,mixed>|null  $schema
     * @param  callable():float  $rng
     * @return array<string,mixed>
     */
    public static function generateRecord(?array $schema, callable $rng, int $index): array
    {
        $base = [
            'id' => SeededRandom::seededUUID($rng),
            'created_at' => SeededRandom::recentDate($rng),
            'updated_at' => SeededRandom::FIXTURE_NOW,
        ];
        if ($schema !== null && ($schema['type'] ?? null) === 'ZodObject' && is_array($schema['shape'] ?? null)) {
            foreach ($schema['shape'] as $key => $fieldSchema) {
                if (is_array($fieldSchema)) {
                    $base[(string) $key] = self::walkSchema($fieldSchema, (string) $key, $rng, $index);
                }
            }
        }

        return $base;
    }

    /**
     * @param  array<string,mixed>|null  $schema
     * @param  array{seed?:int}  $config
     * @return list<array<string,mixed>>
     */
    public static function generateRecords(?array $schema, int $count, string $appType, string $path, array $config = []): array
    {
        $seed = $config['seed'] ?? SeededRandom::seedFromPath($appType, $path);
        $rng = SeededRandom::createSeededRandom($seed);
        $records = [];
        for ($i = 0; $i < $count; $i++) {
            $records[] = self::generateRecord($schema, $rng, $i);
        }

        return $records;
    }

    /**
     * @param  array<string,mixed>  $schema
     * @param  callable():float  $rng
     * @return array<string,mixed>
     */
    private static function walkObject(array $schema, callable $rng, int $index): array
    {
        $result = [];
        if (is_array($schema['shape'] ?? null)) {
            foreach ($schema['shape'] as $key => $fieldSchema) {
                if (is_array($fieldSchema)) {
                    $result[(string) $key] = self::walkSchema($fieldSchema, (string) $key, $rng, $index);
                }
            }
        }

        return $result;
    }

    /**
     * @param  array<string,mixed>  $schema
     * @param  callable():float  $rng
     * @return list<mixed>
     */
    private static function walkArray(array $schema, string $fieldName, callable $rng, int $index): array
    {
        $constraints = is_array($schema['constraints'] ?? null) ? $schema['constraints'] : [];
        $count = is_int($constraints['min'] ?? null) ? $constraints['min'] : 2;
        $elementType = is_array($schema['elementType'] ?? null) ? $schema['elementType'] : ['type' => 'ZodString'];
        $result = [];
        for ($i = 0; $i < $count; $i++) {
            $result[] = self::walkSchema($elementType, $fieldName, $rng, $index + $i);
        }

        return $result;
    }

    /** @param callable():float $rng */
    private static function walkString(string $fieldName, callable $rng, int $index): string
    {
        $s = SemanticGenerator::applySemanticRules($fieldName, $rng, $index);
        if ($s['matched'] && is_string($s['value'])) {
            return $s['value'];
        }

        return "mock-{$fieldName}-{$index}";
    }

    /**
     * @param  array<string,mixed>  $schema
     * @param  callable():float  $rng
     */
    private static function walkNumber(array $schema, string $fieldName, callable $rng, int $index): int|float
    {
        $s = SemanticGenerator::applySemanticRules($fieldName, $rng, $index);
        if ($s['matched'] && (is_int($s['value']) || is_float($s['value']))) {
            return $s['value'];
        }
        $c = is_array($schema['constraints'] ?? null) ? $schema['constraints'] : [];
        $min = is_numeric($c['min'] ?? null) ? (float) $c['min'] : 0.0;
        $max = is_numeric($c['max'] ?? null) ? (float) $c['max'] : 1000.0;
        if (! empty($c['positive']) && $min <= 0.0) {
            $min = 1.0;
        }
        $value = $rng() * ($max - $min) + $min;
        if (! empty($c['int'])) {
            return (int) floor($value);
        }

        return round($value * 100.0) / 100.0;
    }

    /**
     * @param  array<string,mixed>  $schema
     * @param  callable():float  $rng
     */
    private static function walkEnum(array $schema, callable $rng): string
    {
        $vals = $schema['enumValues'] ?? null;
        if (is_array($vals) && $vals !== []) {
            $idx = (int) floor($rng() * count($vals));

            return (string) $vals[$idx];
        }

        return 'unknown';
    }
}
