<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use InvalidArgumentException;
use Normalizer;

/** @phpstan-type Grade array{isCorrect:bool,fraction:int|float,explanation:string} */
final class QuizGrading
{
    private const array FULL = ['isCorrect' => true, 'fraction' => 1, 'explanation' => 'correct'];

    private const array ZERO = ['isCorrect' => false, 'fraction' => 0, 'explanation' => 'incorrect'];

    private const string SPACE = '[\x09-\x0d\p{Z}\x{FEFF}]';

    /** @param array<string,mixed> $options */
    public static function normalizeText(string $value, array $options = []): string
    {
        if ($options['trim'] ?? true) {
            $value = preg_replace('/^'.self::SPACE.'+|'.self::SPACE.'+$/u', '', $value) ?? throw new InvalidArgumentException('Invalid UTF-8');
        }
        if ($options['collapseWhitespace'] ?? true) {
            $value = preg_replace('/'.self::SPACE.'+/u', ' ', $value) ?? throw new InvalidArgumentException('Invalid UTF-8');
        }
        if ($options['caseInsensitive'] ?? true) {
            $value = mb_strtolower($value);
        }
        if ($options['accentFold'] ?? true) {
            $decomposed = Normalizer::normalize($value, Normalizer::FORM_D);
            if ($decomposed === false) {
                throw new InvalidArgumentException('Invalid UTF-8');
            }
            $value = preg_replace('/[\x{0300}-\x{036F}]/u', '', $decomposed) ?? throw new InvalidArgumentException('Invalid UTF-8');
        }

        return $value;
    }

    /** Levenshtein distance over UTF-16 code units, as used by the JS graders. */
    public static function editDistance(string $a, string $b): int
    {
        if ($a === $b) {
            return 0;
        }
        $x = str_split(mb_convert_encoding($a, 'UTF-16LE', 'UTF-8'), 2);
        $y = str_split(mb_convert_encoding($b, 'UTF-16LE', 'UTF-8'), 2);
        if (count($x) < count($y)) {
            [$x,$y] = [$y, $x];
        }
        $row = range(0, count($y));
        foreach ($x as $i => $left) {
            $next = [$i + 1];
            foreach ($y as $j => $right) {
                $next[] = min($next[$j] + 1, $row[$j + 1] + 1, $row[$j] + (int) ($left !== $right));
            }
            $row = $next;
        }

        return $row[count($y)];
    }

    /** @return Grade */
    private static function fraction(float $fraction, bool $partial): array
    {
        if ($fraction >= 1) {
            return self::FULL;
        }

        return $partial && $fraction > 0 ? ['isCorrect' => false, 'fraction' => $fraction, 'explanation' => 'partial'] : self::ZERO;
    }

    /**
     * @param  array<string,mixed>  $payload
     * @param  list<mixed>  $answer  Raw submitted choices. Only valid integer indices count.
     * @return Grade
     */
    public static function gradeMultiChoice(array $payload, array $answer): array
    {
        $correct = array_unique($payload['correctIndices']);
        $submitted = array_unique(array_filter($answer, static fn ($n): bool => (is_int($n) || (is_float($n) && floor($n) === $n)) && $n >= 0 && $n < $payload['optionCount']));
        $hits = count(array_intersect($correct, $submitted));
        $misses = count($submitted) - $hits;
        if ($hits === count($correct) && $misses === 0) {
            return self::FULL;
        }

        return self::fraction($hits / max(1, count($correct)) - $misses / max(1, $payload['optionCount'] - count($correct)), $payload['allowPartial'] ?? false);
    }

    /**
     * @param  array<string,mixed>  $payload
     * @return Grade
     */
    public static function gradeTrueFalse(array $payload, mixed $answer): array
    {
        return $answer === $payload['correct'] ? self::FULL : self::ZERO;
    }

    /**
     * @param  array<string,mixed>  $payload
     * @return Grade
     */
    public static function gradeTypeAnswer(array $payload, ?string $answer): array
    {
        $options = $payload['match'] ?? [];
        $value = self::normalizeText($answer ?? '', $options);
        if ($value === '') {
            return self::ZERO;
        }
        $fuzzy = false;
        foreach ($payload['acceptedAnswers'] as $candidate) {
            $candidate = self::normalizeText($candidate, $options);
            if ($candidate === $value) {
                return self::FULL;
            }
            if (($options['maxEditDistance'] ?? 0) > 0 && self::editDistance($value, $candidate) <= $options['maxEditDistance']) {
                $fuzzy = true;
            }
        }

        return $fuzzy ? ['explanation' => 'correct.fuzzy'] + self::FULL : self::ZERO;
    }

    /**
     * @param  array<string,mixed>  $payload
     * @param  list<string>  $answer
     * @return Grade
     */
    public static function gradeFillBlank(array $payload, array $answer): array
    {
        $hits = 0;
        $total = count($payload['blanks']);
        $match = $payload['match'] ?? [];
        unset($match['maxEditDistance']);
        foreach ($payload['blanks'] as $index => $blank) {
            $hits += (int) self::gradeTypeAnswer(['match' => $match] + $blank, $answer[$index] ?? '')['isCorrect'];
        }

        return ! $total ? self::FULL : self::fraction($hits / $total, $payload['allowPartial'] ?? true);
    }

    /**
     * @param  array<string,mixed>  $payload
     * @return Grade
     */
    public static function gradeNumeric(array $payload, mixed $answer): array
    {
        if ((! is_int($answer) && ! is_float($answer)) || ! is_finite($answer)) {
            return ['explanation' => 'numeric.invalid'] + self::ZERO;
        }

        return abs($answer - $payload['correct']) <= ($payload['tolerance'] ?? 0) ? self::FULL : ['explanation' => 'numeric.outOfTolerance'] + self::ZERO;
    }

    /**
     * @param  array<string,mixed>  $payload
     * @param  array<string,string>|null  $answer
     * @return Grade
     */
    public static function gradeMatching(array $payload, ?array $answer): array
    {
        $hits = 0;
        $total = count($payload['pairs']);
        foreach ($payload['pairs'] as $key => $expected) {
            $hits += (int) (($answer[$key] ?? null) === $expected);
        }

        return ! $total ? self::FULL : self::fraction($hits / $total, $payload['allowPartial'] ?? true);
    }

    public static function computeSpeedFactor(?float $elapsedMs, ?float $timeLimitMs, float $maxFactor): float
    {
        if ($elapsedMs === null || $timeLimitMs === null || ! is_finite($elapsedMs) || ! is_finite($timeLimitMs) || $timeLimitMs <= 0 || $maxFactor <= 0) {
            return 1;
        }

        return 1 + $maxFactor * max(0, 1 - max(0, $elapsedMs) / $timeLimitMs);
    }

    /**
     * @param  array<string,mixed>  $question
     * @param  array<string,mixed>  $options
     * @return array{is_correct:bool,points_earned:float,explanation:string}
     */
    public static function gradeAnswer(array $question, mixed $answer, array $options = []): array
    {
        $payload = $question['payload'];
        $graded = match ($question['kind']) {
            'multi-choice' => self::gradeMultiChoice($payload, $answer),
            'true-false' => self::gradeTrueFalse($payload, $answer),
            'type-answer' => self::gradeTypeAnswer($payload, $answer),
            'fill-blank' => self::gradeFillBlank($payload, $answer),
            'matching' => self::gradeMatching($payload, $answer),
            'numeric' => self::gradeNumeric($payload, $answer),
            default => throw new InvalidArgumentException('Unsupported question kind: '.$question['kind']),
        };
        $factor = $graded['fraction'] > 0 ? self::computeSpeedFactor($options['elapsedMs'] ?? null, $question['timeLimitMs'] ?? null, $options['speedBonusMaxFactor'] ?? 0.5) : 1;

        return ['is_correct' => $graded['isCorrect'], 'points_earned' => (float) (($question['points'] ?? 1) * $graded['fraction'] * $factor), 'explanation' => $graded['explanation']];
    }
}
