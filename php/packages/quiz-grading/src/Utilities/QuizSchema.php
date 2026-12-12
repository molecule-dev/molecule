<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use InvalidArgumentException;
use Molecule\Contracts\ValidationSchema;

/** Strict schema names and payload discriminators exported by @molecule/api-quiz-grading. */
final readonly class QuizSchema implements ValidationSchema
{
    private const array MATCH = ['caseInsensitive?' => 'bool', 'trim?' => 'bool', 'collapseWhitespace?' => 'bool', 'accentFold?' => 'bool'];

    private const array SHAPES = [
        'textMatchOptions' => self::MATCH,
        'fuzzyMatchOptions' => self::MATCH + ['maxEditDistance?' => 'integer'],
        'multiChoicePayload' => ['correctIndices' => 'indices', 'allowPartial?' => 'bool', 'optionCount' => 'positiveInteger'],
        'trueFalsePayload' => ['correct' => 'bool'],
        'typeAnswerPayload' => ['acceptedAnswers' => 'answers', 'match?' => 'fuzzyMatchOptions'],
        'blank' => ['acceptedAnswers' => 'answers'],
        'fillBlankPayload' => ['blanks' => 'blanks', 'match?' => 'textMatchOptions', 'allowPartial?' => 'bool'],
        'numericPayload' => ['correct' => 'number', 'tolerance?' => 'nonnegative'],
        'matchingPayload' => ['pairs' => 'pairs', 'allowPartial?' => 'bool'],
        'question' => ['id?' => 'string', 'kind' => 'string', 'payload' => 'payload', 'points?' => 'nonnegative', 'timeLimitMs?' => 'nonnegative'],
        'gradeOptions' => ['elapsedMs?' => 'nonnegative', 'speedBonusMaxFactor?' => 'nonnegative'],
        'gradeResult' => ['is_correct' => 'bool', 'points_earned' => 'nonnegative', 'explanation?' => 'string'],
    ];

    private const array KINDS = ['multi-choice' => 'multiChoicePayload', 'true-false' => 'trueFalsePayload', 'type-answer' => 'typeAnswerPayload', 'fill-blank' => 'fillBlankPayload', 'numeric' => 'numericPayload', 'matching' => 'matchingPayload'];

    public function __construct(private string $schema = 'question')
    {
        if (! isset(self::SHAPES[$schema])) {
            throw new InvalidArgumentException("Unknown quiz schema: $schema");
        }
    }

    /** @return array<string,mixed> */
    public function parse(mixed $data): array
    {
        $result = $this->safeParse($data);
        if (! $result['success']) {
            throw new InvalidArgumentException($result['error']['issues'][0]['message']);
        }

        return $result['data'];
    }

    /** @return array{success:true,data:array<string,mixed>}|array{success:false,error:array{issues:list<array{path:list<int|string>,message:string}>}} */
    public function safeParse(mixed $data): array
    {
        if (is_array($data) && self::matches($data, $this->schema)) {
            return ['success' => true, 'data' => $data];
        }

        return ['success' => false, 'error' => ['issues' => [['path' => [], 'message' => 'Invalid quiz '.$this->schema]]]];
    }

    private static function matches(mixed $value, string $type): bool
    {
        if (isset(self::SHAPES[$type])) {
            if (! is_array($value)) {
                return false;
            }
            $unknown = $value;
            foreach (self::SHAPES[$type] as $property => $rule) {
                $name = rtrim($property, '?');
                if (! array_key_exists($name, $value) && str_ends_with($property, '?')) {
                    continue;
                }
                if ($rule === 'payload') {
                    $rule = self::KINDS[$value['kind']] ?? 'invalid';
                }
                if (! self::matches($value[$name] ?? null, $rule)) {
                    return false;
                }
                unset($unknown[$name]);
            }

            return ! $unknown;
        }

        return match ($type) {
            'string' => is_string($value),
            'bool' => is_bool($value),
            'number' => (is_int($value) || is_float($value)) && is_finite($value),
            'nonnegative' => self::matches($value, 'number') && $value >= 0,
            'integer' => self::matches($value, 'nonnegative') && $value <= 9007199254740991 && floor($value) === $value * 1.0,
            'positiveInteger' => self::matches($value, 'integer') && $value > 0,
            'pairs' => is_array($value) && (! $value || ! array_is_list($value)) && array_all($value, static fn ($entry): bool => is_string($entry)),
            'answers' => is_array($value) && array_is_list($value) && $value && array_all($value, static fn ($entry): bool => is_string($entry)),
            'indices' => is_array($value) && array_is_list($value) && array_all($value, static fn ($entry): bool => self::matches($entry, 'integer')),
            'blanks' => is_array($value) && array_is_list($value) && $value && array_all($value, static fn ($entry): bool => self::matches($entry, 'blank')),
            default => false,
        };
    }
}
