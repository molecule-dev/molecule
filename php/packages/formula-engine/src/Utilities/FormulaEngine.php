<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use InvalidArgumentException;
use RuntimeException;

/**
 * Pure spreadsheet formula tokenizer, parser, evaluator, dependency tracker,
 * and built-in Excel-compatible function library.
 *
 * @phpstan-type FormulaError array{type:'error',code:string,message?:string}
 * @phpstan-type CellCoord array{col:int,row:int}
 * @phpstan-type CellRange array{start:CellCoord,end:CellCoord}
 * @phpstan-type Token array{kind:string,value:string,position:int,errorCode?:string}
 */
final class FormulaEngine
{
    private const int EXCEL_EPOCH_MS = -2209161600000;

    private const int MS_PER_DAY = 86_400_000;

    /** @var list<string> */
    private const array ERROR_CODES = [
        '#DIV/0!',
        '#VALUE!',
        '#REF!',
        '#NAME?',
        '#NUM!',
        '#N/A',
        '#CIRC!',
    ];

    /** @var array<string,true> */
    private const array TWO_CHAR_OPS = [
        '<=' => true,
        '>=' => true,
        '<>' => true,
    ];

    /** @var array<string,true> */
    private const array SINGLE_OPS = [
        '+' => true,
        '-' => true,
        '*' => true,
        '/' => true,
        '^' => true,
        '&' => true,
        '=' => true,
        '<' => true,
        '>' => true,
        '%' => true,
    ];

    /** @var list<string> */
    public const array BUILTIN_NAMES = [
        'SUM', 'AVERAGE', 'AVG', 'MIN', 'MAX', 'COUNT', 'COUNTA', 'COUNTIF', 'SUMIF',
        'IF', 'AND', 'OR', 'NOT', 'IFS', 'SWITCH', 'IFERROR', 'ISERROR', 'ISNUMBER', 'ISBLANK',
        'CONCAT', 'CONCATENATE', 'LEFT', 'RIGHT', 'MID', 'LEN', 'TRIM', 'UPPER', 'LOWER', 'SUBSTITUTE',
        'ROUND', 'ABS', 'MOD', 'POWER', 'SQRT', 'INT', 'CEILING', 'FLOOR',
        'DATE', 'TODAY', 'NOW', 'YEAR', 'MONTH', 'DAY', 'DATEDIFF', 'DATEDIF',
    ];

    public function __construct() {}

    // --- References ---

    public static function columnLettersToIndex(string $letters): int
    {
        $n = 0;
        $upper = strtoupper($letters);
        $len = strlen($upper);
        for ($i = 0; $i < $len; $i++) {
            $code = ord($upper[$i]) - 64;
            if ($code < 1 || $code > 26) {
                throw new InvalidArgumentException("Invalid column letter: {$letters}");
            }
            $n = $n * 26 + $code;
        }

        return $n - 1;
    }

    public static function columnIndexToLetters(int $index): string
    {
        if ($index < 0) {
            throw new InvalidArgumentException("Invalid column index: {$index}");
        }
        $n = $index + 1;
        $s = '';
        while ($n > 0) {
            $r = ($n - 1) % 26;
            $s = chr(65 + $r).$s;
            $n = intdiv($n - 1, 26);
        }

        return $s;
    }

    /** @return CellCoord|null */
    public static function parseCellReference(string $ref): ?array
    {
        if (preg_match('/^\$?([A-Za-z]+)\$?(\d+)$/D', $ref, $m) !== 1) {
            return null;
        }
        $col = self::columnLettersToIndex($m[1]);
        $row = ((int) $m[2]) - 1;
        if ($row < 0) {
            return null;
        }

        return ['col' => $col, 'row' => $row];
    }

    /** @return CellRange|null */
    public static function parseCellRange(string $ref): ?array
    {
        if (preg_match('/^(\$?[A-Za-z]+\$?\d+):(\$?[A-Za-z]+\$?\d+)$/D', $ref, $m) !== 1) {
            return null;
        }
        $a = self::parseCellReference($m[1]);
        $b = self::parseCellReference($m[2]);
        if ($a === null || $b === null) {
            return null;
        }

        return [
            'start' => ['col' => min($a['col'], $b['col']), 'row' => min($a['row'], $b['row'])],
            'end' => ['col' => max($a['col'], $b['col']), 'row' => max($a['row'], $b['row'])],
        ];
    }

    /** @param CellCoord $coord */
    public static function formatCellReference(array $coord): string
    {
        return self::columnIndexToLetters($coord['col']).($coord['row'] + 1);
    }

    /** @param CellCoord $coord */
    public static function refOf(array $coord): string
    {
        return self::formatCellReference($coord);
    }

    /**
     * @param  CellRange  $range
     * @return list<CellCoord>
     */
    public static function iterateRange(array $range): array
    {
        $out = [];
        for ($r = $range['start']['row']; $r <= $range['end']['row']; $r++) {
            for ($c = $range['start']['col']; $c <= $range['end']['col']; $c++) {
                $out[] = ['col' => $c, 'row' => $r];
            }
        }

        return $out;
    }

    /** @param CellCoord $coord */
    public static function coordKey(array $coord): string
    {
        return $coord['col'].','.$coord['row'];
    }

    // --- Values & Errors ---

    /** @return FormulaError */
    public static function makeError(string $code, ?string $message = null): array
    {
        return $message === null
            ? ['type' => 'error', 'code' => $code]
            : ['type' => 'error', 'code' => $code, 'message' => $message];
    }

    public static function isError(mixed $value): bool
    {
        return is_array($value) && ($value['type'] ?? null) === 'error' && isset($value['code']) && is_string($value['code']);
    }

    /**
     * @param  list<mixed>  $values
     * @return FormulaError|null
     */
    public static function firstError(array $values): ?array
    {
        foreach ($values as $v) {
            if (self::isError($v)) {
                /** @var FormulaError $v */
                return $v;
            }
        }

        return null;
    }

    /** @return int|float|FormulaError */
    public static function toNumber(mixed $value): int|float|array
    {
        if (self::isError($value)) {
            /** @var FormulaError $value */
            return $value;
        }
        if ($value === null) {
            return 0;
        }
        if (is_int($value) || is_float($value)) {
            return $value;
        }
        if (is_bool($value)) {
            return $value ? 1 : 0;
        }
        if ($value instanceof DateTimeInterface) {
            return self::dateToSerial($value);
        }
        if (is_string($value)) {
            $trimmed = trim($value);
            if ($trimmed === '') {
                return 0;
            }
            if (is_numeric($trimmed)) {
                $f = (float) $trimmed;
                if (is_finite($f)) {
                    return self::normalizeNumber($f);
                }
            }

            return self::makeError('#VALUE!', "Cannot coerce \"{$value}\" to number");
        }

        return self::makeError('#VALUE!');
    }

    /** @return string|FormulaError */
    public static function toStringValue(mixed $value): string|array
    {
        if (self::isError($value)) {
            /** @var FormulaError $value */
            return $value;
        }
        if ($value === null) {
            return '';
        }
        if (is_string($value)) {
            return $value;
        }
        if (is_int($value) || is_float($value)) {
            if (! is_finite((float) $value)) {
                return self::makeError('#NUM!');
            }
            if ((float) $value === 0.0) {
                return '0';
            }

            return (string) self::normalizeNumber($value);
        }
        if (is_bool($value)) {
            return $value ? 'TRUE' : 'FALSE';
        }
        if ($value instanceof DateTimeInterface) {
            return DateTimeImmutable::createFromInterface($value)
                ->setTimezone(new DateTimeZone('UTC'))
                ->format('Y-m-d\TH:i:s.v\Z');
        }

        return self::makeError('#VALUE!');
    }

    /** @return bool|FormulaError */
    public static function toBoolean(mixed $value): bool|array
    {
        if (self::isError($value)) {
            /** @var FormulaError $value */
            return $value;
        }
        if (is_bool($value)) {
            return $value;
        }
        if ($value === null) {
            return false;
        }
        if (is_int($value) || is_float($value)) {
            return (float) $value !== 0.0;
        }
        if (is_string($value)) {
            $u = strtoupper(trim($value));
            if ($u === 'TRUE') {
                return true;
            }
            if ($u === 'FALSE') {
                return false;
            }

            return self::makeError('#VALUE!', "Cannot coerce \"{$value}\" to boolean");
        }

        return self::makeError('#VALUE!');
    }

    public static function dateToSerial(DateTimeInterface $date): int|float
    {
        $ms = self::epochMs($date);

        return self::normalizeNumber(($ms - self::EXCEL_EPOCH_MS) / self::MS_PER_DAY);
    }

    public static function serialToDate(int|float $serial): DateTimeImmutable
    {
        $ms = (int) round(self::EXCEL_EPOCH_MS + ((float) $serial) * self::MS_PER_DAY);

        return self::fromEpochMs($ms);
    }

    /** @return int|FormulaError */
    public static function compareValues(mixed $left, mixed $right): int|array
    {
        if (self::isError($left)) {
            /** @var FormulaError $left */
            return $left;
        }
        if (self::isError($right)) {
            /** @var FormulaError $right */
            return $right;
        }
        if (is_int($left) || is_float($left) || is_bool($left) || $left === null) {
            $ln = self::toNumber($left);
            if (self::isError($ln)) {
                /** @var FormulaError $ln */
                return $ln;
            }
            if (is_string($right)) {
                return -1;
            }
            $rn = self::toNumber($right);
            if (self::isError($rn)) {
                /** @var FormulaError $rn */
                return $rn;
            }
            $lf = (float) $ln;
            $rf = (float) $rn;

            return $lf === $rf ? 0 : ($lf < $rf ? -1 : 1);
        }
        if ($left instanceof DateTimeInterface) {
            $ln = (float) self::dateToSerial($left);
            $rn = self::toNumber($right);
            if (self::isError($rn)) {
                /** @var FormulaError $rn */
                return $rn;
            }
            $rf = (float) $rn;

            return $ln === $rf ? 0 : ($ln < $rf ? -1 : 1);
        }
        if (is_string($left)) {
            if (is_int($right) || is_float($right) || is_bool($right) || $right === null || $right instanceof DateTimeInterface) {
                return 1;
            }
            if (is_string($right)) {
                $a = mb_strtoupper($left, 'UTF-8');
                $b = mb_strtoupper($right, 'UTF-8');

                return $a === $b ? 0 : ($a < $b ? -1 : 1);
            }
        }

        return self::makeError('#VALUE!');
    }

    // --- Tokenizer ---

    /** @return list<Token> */
    public static function tokenize(string $input): array
    {
        $tokens = [];
        $len = strlen($input);
        $i = 0;

        while ($i < $len) {
            $ch = $input[$i];

            if ($ch === ' ' || $ch === "\t" || $ch === "\n" || $ch === "\r") {
                $i++;

                continue;
            }

            if ($ch === '"') {
                $start = $i;
                $i++;
                $value = '';
                while ($i < $len) {
                    $c = $input[$i];
                    if ($c === '"') {
                        if ($i + 1 < $len && $input[$i + 1] === '"') {
                            $value .= '"';
                            $i += 2;

                            continue;
                        }
                        break;
                    }
                    $value .= $c;
                    $i++;
                }
                if ($i >= $len || $input[$i] !== '"') {
                    throw new RuntimeException("Unterminated string literal at position {$start}");
                }
                $i++;
                $tokens[] = ['kind' => 'string', 'value' => $value, 'position' => $start];

                continue;
            }

            if ($ch === '#') {
                $start = $i;
                $matched = null;
                foreach (self::ERROR_CODES as $code) {
                    if (substr($input, $i, strlen($code)) === $code) {
                        $matched = $code;
                        break;
                    }
                }
                if ($matched !== null) {
                    $tokens[] = ['kind' => 'error', 'value' => $matched, 'position' => $start, 'errorCode' => $matched];
                    $i += strlen($matched);

                    continue;
                }
                throw new RuntimeException("Unrecognized error code at position {$start}");
            }

            if (self::isDigit($ch) || ($ch === '.' && $i + 1 < $len && self::isDigit($input[$i + 1]))) {
                $start = $i;
                while ($i < $len && self::isDigit($input[$i])) {
                    $i++;
                }
                if ($i < $len && $input[$i] === '.') {
                    $i++;
                    while ($i < $len && self::isDigit($input[$i])) {
                        $i++;
                    }
                }
                if ($i < $len && ($input[$i] === 'e' || $input[$i] === 'E')) {
                    $i++;
                    if ($i < $len && ($input[$i] === '+' || $input[$i] === '-')) {
                        $i++;
                    }
                    while ($i < $len && self::isDigit($input[$i])) {
                        $i++;
                    }
                }
                $tokens[] = ['kind' => 'number', 'value' => substr($input, $start, $i - $start), 'position' => $start];

                continue;
            }

            if (self::isLetter($ch) || $ch === '$' || $ch === '_') {
                $start = $i;
                while (
                    $i < $len && (
                        self::isLetter($input[$i])
                        || self::isDigit($input[$i])
                        || $input[$i] === '$'
                        || $input[$i] === '_'
                        || $input[$i] === '.'
                        || $input[$i] === ':'
                    )
                ) {
                    $i++;
                }
                $text = substr($input, $start, $i - $start);
                if (preg_match('/^TRUE$/iD', $text) === 1) {
                    $tokens[] = ['kind' => 'boolean', 'value' => 'TRUE', 'position' => $start];

                    continue;
                }
                if (preg_match('/^FALSE$/iD', $text) === 1) {
                    $tokens[] = ['kind' => 'boolean', 'value' => 'FALSE', 'position' => $start];

                    continue;
                }
                if (preg_match('/^\$?[A-Za-z]+\$?\d+:\$?[A-Za-z]+\$?\d+$/D', $text) === 1) {
                    $tokens[] = ['kind' => 'range', 'value' => $text, 'position' => $start];

                    continue;
                }
                if (preg_match('/^\$?[A-Za-z]+\$?\d+$/D', $text) === 1) {
                    $tokens[] = ['kind' => 'reference', 'value' => $text, 'position' => $start];

                    continue;
                }
                $tokens[] = ['kind' => 'identifier', 'value' => $text, 'position' => $start];

                continue;
            }

            if ($i + 1 < $len) {
                $two = substr($input, $i, 2);
                if (isset(self::TWO_CHAR_OPS[$two])) {
                    $tokens[] = ['kind' => 'op', 'value' => $two, 'position' => $i];
                    $i += 2;

                    continue;
                }
            }

            if (isset(self::SINGLE_OPS[$ch])) {
                $tokens[] = ['kind' => 'op', 'value' => $ch, 'position' => $i];
                $i++;

                continue;
            }

            if ($ch === '(') {
                $tokens[] = ['kind' => 'lparen', 'value' => '(', 'position' => $i];
                $i++;

                continue;
            }
            if ($ch === ')') {
                $tokens[] = ['kind' => 'rparen', 'value' => ')', 'position' => $i];
                $i++;

                continue;
            }
            if ($ch === ',') {
                $tokens[] = ['kind' => 'comma', 'value' => ',', 'position' => $i];
                $i++;

                continue;
            }

            throw new RuntimeException("Unexpected character '{$ch}' at position {$i}");
        }

        return $tokens;
    }

    // --- Parser ---

    /** @return array<string,mixed> */
    public static function parseFormula(string $input): array
    {
        $trimmed = ltrim($input);
        $body = str_starts_with($trimmed, '=') ? substr($trimmed, 1) : $input;
        $tokens = self::tokenize($body);
        if ($tokens === []) {
            throw new RuntimeException('Empty formula');
        }
        $pos = 0;
        $node = self::parseComparison($tokens, $pos);
        if ($pos < count($tokens)) {
            $t = $tokens[$pos];
            throw new RuntimeException("Unexpected token '{$t['value']}' at position {$t['position']}");
        }

        return $node;
    }

    // --- Dependencies ---

    /**
     * @param  array<string,mixed>  $node
     * @return list<CellCoord>
     */
    public static function collectReferences(array $node): array
    {
        return self::walkRefs($node);
    }

    /**
     * @param  array<string,list<string>>  $dependents
     * @param  list<string>  $keys
     * @return array{order:list<string>,cycle:list<string>}
     */
    public static function topologicalSort(array $dependents, array $keys): array
    {
        /** @var array<string,int> $inDegree */
        $inDegree = [];
        /** @var array<string,true> $set */
        $set = [];
        foreach ($keys as $k) {
            $set[$k] = true;
            $inDegree[$k] = 0;
        }
        foreach (array_keys($set) as $k) {
            foreach ($dependents[$k] ?? [] as $target) {
                if (! isset($set[$target])) {
                    continue;
                }
                $inDegree[$target] = ($inDegree[$target] ?? 0) + 1;
            }
        }
        /** @var list<string> $queue */
        $queue = [];
        foreach ($inDegree as $k => $d) {
            if ($d === 0) {
                $queue[] = $k;
            }
        }
        $order = [];
        $inOrder = [];
        $head = 0;
        while ($head < count($queue)) {
            $k = $queue[$head++];
            $order[] = $k;
            $inOrder[$k] = true;
            foreach ($dependents[$k] ?? [] as $target) {
                if (! isset($set[$target])) {
                    continue;
                }
                $next = ($inDegree[$target] ?? 0) - 1;
                $inDegree[$target] = $next;
                if ($next === 0) {
                    $queue[] = $target;
                }
            }
        }
        $cycle = [];
        foreach (array_keys($set) as $k) {
            if (! isset($inOrder[$k])) {
                $cycle[] = $k;
            }
        }

        return ['order' => $order, 'cycle' => $cycle];
    }

    // --- Evaluator ---

    /**
     * @param  array<string,mixed>  $node
     * @param  callable(CellCoord):mixed  $resolveCell
     * @param  array{now?:callable():DateTimeInterface}  $options
     */
    public static function evaluate(array $node, callable $resolveCell, array $options = []): mixed
    {
        $nowFn = $options['now'] ?? static fn (): DateTimeImmutable => new DateTimeImmutable('now', new DateTimeZone('UTC'));

        return self::evalNode($node, $resolveCell, $nowFn);
    }

    /**
     * @param  array<string,mixed>  $node
     * @param  callable(CellCoord):mixed  $resolveCell
     * @param  callable():DateTimeInterface  $nowFn
     */
    private static function evalNode(array $node, callable $resolveCell, callable $nowFn): mixed
    {
        return match ($node['kind']) {
            'number', 'string', 'boolean' => $node['value'],
            'errorLiteral' => self::makeError((string) $node['code']),
            'reference' => $resolveCell($node['coord']),
            'range' => $resolveCell($node['range']['start']),
            'unary' => self::evalUnary((string) $node['op'], self::evalNode($node['operand'], $resolveCell, $nowFn)),
            'binary' => self::evalBinary(
                (string) $node['op'],
                self::evalNode($node['left'], $resolveCell, $nowFn),
                self::evalNode($node['right'], $resolveCell, $nowFn),
            ),
            'call' => self::evalCall((string) $node['name'], $node['args'], $resolveCell, $nowFn),
            default => self::makeError('#VALUE!'),
        };
    }

    private static function evalUnary(string $op, mixed $operand): mixed
    {
        if (self::isError($operand)) {
            return $operand;
        }
        $n = self::toNumber($operand);
        if (self::isError($n)) {
            return $n;
        }
        $nf = (float) $n;

        return match ($op) {
            '+' => $n,
            '-' => self::normalizeNumber(-$nf),
            '%' => self::normalizeNumber($nf / 100.0),
            default => self::makeError('#VALUE!'),
        };
    }

    private static function evalBinary(string $op, mixed $left, mixed $right): mixed
    {
        if (self::isError($left)) {
            return $left;
        }
        if (self::isError($right)) {
            return $right;
        }
        if ($op === '&') {
            $l = self::toStringValue($left);
            if (self::isError($l)) {
                return $l;
            }
            $r = self::toStringValue($right);
            if (self::isError($r)) {
                return $r;
            }

            /** @var string $l */
            /** @var string $r */
            return $l.$r;
        }
        if (in_array($op, ['=', '<>', '<', '<=', '>', '>='], true)) {
            $cmp = self::compareValues($left, $right);
            if (self::isError($cmp)) {
                return $cmp;
            }

            return match ($op) {
                '=' => $cmp === 0,
                '<>' => $cmp !== 0,
                '<' => $cmp < 0,
                '<=' => $cmp <= 0,
                '>' => $cmp > 0,
                default => $cmp >= 0,
            };
        }

        $l = self::toNumber($left);
        if (self::isError($l)) {
            return $l;
        }
        $r = self::toNumber($right);
        if (self::isError($r)) {
            return $r;
        }
        $lf = (float) $l;
        $rf = (float) $r;

        return match ($op) {
            '+' => self::normalizeNumber($lf + $rf),
            '-' => self::normalizeNumber($lf - $rf),
            '*' => self::normalizeNumber($lf * $rf),
            '/' => $rf === 0.0 ? self::makeError('#DIV/0!') : self::normalizeNumber($lf / $rf),
            '^' => (static function (float $a, float $b): mixed {
                $v = $a ** $b;
                if (! is_finite($v)) {
                    return self::makeError('#NUM!');
                }

                return self::normalizeNumber($v);
            })($lf, $rf),
            default => self::makeError('#VALUE!', "Unknown operator: {$op}"),
        };
    }

    /**
     * @param  list<array<string,mixed>>  $argNodes
     * @param  callable(CellCoord):mixed  $resolveCell
     * @param  callable():DateTimeInterface  $nowFn
     */
    private static function evalCall(string $name, array $argNodes, callable $resolveCell, callable $nowFn): mixed
    {
        if (! in_array($name, self::BUILTIN_NAMES, true)) {
            return self::makeError('#NAME?', "Unknown function: {$name}");
        }

        /** @var list<array{isRange:bool,value:mixed}> $args */
        $args = [];
        foreach ($argNodes as $arg) {
            if (($arg['kind'] ?? '') === 'range') {
                $expanded = [];
                foreach (self::iterateRange($arg['range']) as $coord) {
                    $expanded[] = $resolveCell($coord);
                }
                $args[] = ['isRange' => true, 'value' => $expanded];
            } else {
                $args[] = ['isRange' => false, 'value' => self::evalNode($arg, $resolveCell, $nowFn)];
            }
        }

        return self::callBuiltin($name, $args, $nowFn);
    }

    /**
     * @param  list<array{isRange:bool,value:mixed}>  $args
     * @param  callable():DateTimeInterface  $nowFn
     */
    private static function callBuiltin(string $name, array $args, callable $nowFn): mixed
    {
        return match ($name) {
            'SUM' => self::fnSum($args),
            'AVERAGE', 'AVG' => self::fnAverage($args),
            'MIN' => self::fnMin($args),
            'MAX' => self::fnMax($args),
            'COUNT' => self::fnCount($args),
            'COUNTA' => self::fnCountA($args),
            'COUNTIF' => self::fnCountIf($args),
            'SUMIF' => self::fnSumIf($args),
            'IF' => self::fnIf($args),
            'AND' => self::fnAnd($args),
            'OR' => self::fnOr($args),
            'NOT' => self::fnNot($args),
            'IFS' => self::fnIfs($args),
            'SWITCH' => self::fnSwitch($args),
            'IFERROR' => self::fnIfError($args),
            'ISERROR' => self::isError(self::asScalar($args[0] ?? null)),
            'ISNUMBER' => (static function (mixed $v): bool {
                return is_int($v) || is_float($v);
            })(self::asScalar($args[0] ?? null)),
            'ISBLANK' => self::asScalar($args[0] ?? null) === null,
            'CONCAT', 'CONCATENATE' => self::fnConcat($args),
            'LEFT' => self::fnLeft($args),
            'RIGHT' => self::fnRight($args),
            'MID' => self::fnMid($args),
            'LEN' => self::fnLen($args),
            'TRIM' => self::fnTrim($args),
            'UPPER' => self::fnUpper($args),
            'LOWER' => self::fnLower($args),
            'SUBSTITUTE' => self::fnSubstitute($args),
            'ROUND' => self::fnRound($args),
            'ABS' => self::fnAbs($args),
            'MOD' => self::fnMod($args),
            'POWER' => self::fnPower($args),
            'SQRT' => self::fnSqrt($args),
            'INT' => self::fnInt($args),
            'CEILING' => self::fnCeiling($args),
            'FLOOR' => self::fnFloor($args),
            'DATE' => self::fnDate($args),
            'TODAY' => self::fnToday($nowFn),
            'NOW' => DateTimeImmutable::createFromInterface($nowFn())->setTimezone(new DateTimeZone('UTC')),
            'YEAR' => self::fnDatePart($args, 'Y'),
            'MONTH' => self::fnDatePart($args, 'n'),
            'DAY' => self::fnDatePart($args, 'j'),
            'DATEDIFF', 'DATEDIF' => self::fnDateDiff($args),
            default => self::makeError('#NAME?', "Unknown function: {$name}"),
        };
    }

    /**
     * @param  array{isRange:bool,value:mixed}|null  $arg
     * @return list<mixed>
     */
    private static function flattenArg(?array $arg): array
    {
        if ($arg === null) {
            return [null];
        }
        if ($arg['isRange']) {
            /** @var list<mixed> $vals */
            $vals = $arg['value'];

            return $vals;
        }

        return [$arg['value']];
    }

    /**
     * @param  list<array{isRange:bool,value:mixed}>  $args
     * @return list<mixed>
     */
    private static function flattenAll(array $args): array
    {
        $out = [];
        foreach ($args as $a) {
            if ($a['isRange']) {
                foreach ($a['value'] as $v) {
                    $out[] = $v;
                }
            } else {
                $out[] = $a['value'];
            }
        }

        return $out;
    }

    /** @param array{isRange:bool,value:mixed}|null $arg */
    private static function asScalar(?array $arg): mixed
    {
        if ($arg === null) {
            return null;
        }
        if ($arg['isRange']) {
            /** @var list<mixed> $vals */
            $vals = $arg['value'];

            return $vals[0] ?? null;
        }

        return $arg['value'];
    }

    /**
     * @param  array{isRange:bool,value:mixed}|null  $arg
     * @return int|float|FormulaError
     */
    private static function asScalarNumber(?array $arg): int|float|array
    {
        return self::toNumber(self::asScalar($arg));
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnSum(array $args): mixed
    {
        $total = 0.0;
        foreach (self::flattenAll($args) as $v) {
            if (self::isError($v)) {
                return $v;
            }
            if (is_int($v) || is_float($v)) {
                $total += (float) $v;
            } elseif ($v instanceof DateTimeInterface) {
                $total += (float) self::dateToSerial($v);
            } elseif (is_bool($v)) {
                $total += $v ? 1.0 : 0.0;
            }
        }

        return self::normalizeNumber($total);
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnAverage(array $args): mixed
    {
        $total = 0.0;
        $count = 0;
        foreach (self::flattenAll($args) as $v) {
            if (self::isError($v)) {
                return $v;
            }
            if (is_int($v) || is_float($v)) {
                $total += (float) $v;
                $count++;
            } elseif (is_bool($v)) {
                $total += $v ? 1.0 : 0.0;
                $count++;
            } elseif ($v instanceof DateTimeInterface) {
                $total += (float) self::dateToSerial($v);
                $count++;
            }
        }
        if ($count === 0) {
            return self::makeError('#DIV/0!');
        }

        return self::normalizeNumber($total / $count);
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnMin(array $args): mixed
    {
        $min = INF;
        $seen = false;
        foreach (self::flattenAll($args) as $v) {
            if (self::isError($v)) {
                return $v;
            }
            if (is_int($v) || is_float($v)) {
                $n = (float) $v;
            } elseif ($v instanceof DateTimeInterface) {
                $n = (float) self::dateToSerial($v);
            } elseif (is_bool($v)) {
                $n = $v ? 1.0 : 0.0;
            } else {
                continue;
            }
            if ($n < $min) {
                $min = $n;
            }
            $seen = true;
        }

        return $seen ? self::normalizeNumber($min) : 0;
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnMax(array $args): mixed
    {
        $max = -INF;
        $seen = false;
        foreach (self::flattenAll($args) as $v) {
            if (self::isError($v)) {
                return $v;
            }
            if (is_int($v) || is_float($v)) {
                $n = (float) $v;
            } elseif ($v instanceof DateTimeInterface) {
                $n = (float) self::dateToSerial($v);
            } elseif (is_bool($v)) {
                $n = $v ? 1.0 : 0.0;
            } else {
                continue;
            }
            if ($n > $max) {
                $max = $n;
            }
            $seen = true;
        }

        return $seen ? self::normalizeNumber($max) : 0;
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnCount(array $args): int
    {
        $n = 0;
        foreach (self::flattenAll($args) as $v) {
            if (is_int($v) || is_float($v) || $v instanceof DateTimeInterface) {
                $n++;
            }
        }

        return $n;
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnCountA(array $args): int
    {
        $n = 0;
        foreach (self::flattenAll($args) as $v) {
            if ($v !== null && $v !== '') {
                $n++;
            }
        }

        return $n;
    }

    private static function matchesCriteria(mixed $value, mixed $criteria): bool
    {
        if (self::isError($value) || self::isError($criteria)) {
            return false;
        }
        $critStr = match (true) {
            is_string($criteria) => $criteria,
            is_int($criteria), is_float($criteria) => (string) self::normalizeNumber($criteria),
            is_bool($criteria) => $criteria ? 'TRUE' : 'FALSE',
            default => '',
        };
        preg_match('/^(<=|>=|<>|<|>|=)?(.*)$/s', $critStr, $m);
        $op = ($m[1] ?? '') !== '' ? $m[1] : '=';
        $rhsRaw = $m[2] ?? '';

        $rhs = $rhsRaw;
        $trimmed = trim($rhsRaw);
        if ($trimmed !== '' && is_numeric($trimmed) && is_finite((float) $trimmed)) {
            $rhs = self::normalizeNumber((float) $trimmed);
        }
        if (strtoupper($rhsRaw) === 'TRUE') {
            $rhs = true;
        }
        if (strtoupper($rhsRaw) === 'FALSE') {
            $rhs = false;
        }

        if ($op === '=' && is_string($rhs) && preg_match('/[*?]/', $rhs) === 1) {
            if (! is_string($value)) {
                return false;
            }
            $quoted = preg_quote($rhs, '/');
            $pattern = str_replace(['\\*', '\\?'], ['.*', '.'], $quoted);

            return preg_match('/^'.$pattern.'$/iu', $value) === 1;
        }

        $cmp = self::compareValues($value, $rhs);
        if (self::isError($cmp)) {
            return false;
        }

        return match ($op) {
            '=' => $cmp === 0,
            '<>' => $cmp !== 0,
            '<' => $cmp < 0,
            '<=' => $cmp <= 0,
            '>' => $cmp > 0,
            default => $cmp >= 0,
        };
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnCountIf(array $args): mixed
    {
        if (count($args) !== 2) {
            return self::makeError('#VALUE!', 'COUNTIF requires exactly 2 arguments');
        }
        $range = self::flattenArg($args[0]);
        $crit = self::asScalar($args[1]);
        if (self::isError($crit)) {
            return $crit;
        }
        $n = 0;
        foreach ($range as $v) {
            if (self::isError($v)) {
                return $v;
            }
            if (self::matchesCriteria($v, $crit)) {
                $n++;
            }
        }

        return $n;
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnSumIf(array $args): mixed
    {
        $argc = count($args);
        if ($argc < 2 || $argc > 3) {
            return self::makeError('#VALUE!', 'SUMIF requires 2 or 3 arguments');
        }
        $matchRange = self::flattenArg($args[0]);
        $crit = self::asScalar($args[1]);
        if (self::isError($crit)) {
            return $crit;
        }
        $sumRange = $argc === 3 ? self::flattenArg($args[2]) : $matchRange;
        $total = 0.0;
        foreach ($matchRange as $i => $v) {
            if (self::isError($v)) {
                return $v;
            }
            if (! self::matchesCriteria($v, $crit)) {
                continue;
            }
            $target = $sumRange[$i] ?? null;
            if (self::isError($target)) {
                return $target;
            }
            if (is_int($target) || is_float($target)) {
                $total += (float) $target;
            } elseif ($target instanceof DateTimeInterface) {
                $total += (float) self::dateToSerial($target);
            } elseif (is_bool($target)) {
                $total += $target ? 1.0 : 0.0;
            }
        }

        return self::normalizeNumber($total);
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnIf(array $args): mixed
    {
        $argc = count($args);
        if ($argc < 2 || $argc > 3) {
            return self::makeError('#VALUE!', 'IF requires 2 or 3 arguments');
        }
        $cond = self::asScalar($args[0]);
        if (self::isError($cond)) {
            return $cond;
        }
        $b = self::toBoolean($cond);
        if (self::isError($b)) {
            return $b;
        }
        if ($b) {
            return self::asScalar($args[1]);
        }

        return $argc === 3 ? self::asScalar($args[2]) : false;
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnAnd(array $args): mixed
    {
        $flat = self::flattenAll($args);
        if ($flat === []) {
            return self::makeError('#VALUE!', 'AND requires at least one argument');
        }
        foreach ($flat as $v) {
            if (self::isError($v)) {
                return $v;
            }
            $b = self::toBoolean($v);
            if (self::isError($b)) {
                return $b;
            }
            if (! $b) {
                return false;
            }
        }

        return true;
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnOr(array $args): mixed
    {
        $flat = self::flattenAll($args);
        if ($flat === []) {
            return self::makeError('#VALUE!', 'OR requires at least one argument');
        }
        foreach ($flat as $v) {
            if (self::isError($v)) {
                return $v;
            }
            $b = self::toBoolean($v);
            if (self::isError($b)) {
                return $b;
            }
            if ($b) {
                return true;
            }
        }

        return false;
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnNot(array $args): mixed
    {
        if (count($args) !== 1) {
            return self::makeError('#VALUE!', 'NOT requires exactly 1 argument');
        }
        $v = self::asScalar($args[0]);
        if (self::isError($v)) {
            return $v;
        }
        $b = self::toBoolean($v);
        if (self::isError($b)) {
            return $b;
        }

        return ! $b;
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnIfs(array $args): mixed
    {
        $argc = count($args);
        if ($argc < 2 || $argc % 2 !== 0) {
            return self::makeError('#VALUE!', 'IFS requires pairs of (condition, value)');
        }
        for ($i = 0; $i < $argc; $i += 2) {
            $c = self::asScalar($args[$i]);
            if (self::isError($c)) {
                return $c;
            }
            $b = self::toBoolean($c);
            if (self::isError($b)) {
                return $b;
            }
            if ($b) {
                return self::asScalar($args[$i + 1]);
            }
        }

        return self::makeError('#N/A', 'IFS: no condition matched');
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnSwitch(array $args): mixed
    {
        $argc = count($args);
        if ($argc < 3) {
            return self::makeError('#VALUE!', 'SWITCH requires at least 3 arguments');
        }
        $subject = self::asScalar($args[0]);
        if (self::isError($subject)) {
            return $subject;
        }
        $i = 1;
        while ($i + 1 < $argc) {
            $candidate = self::asScalar($args[$i]);
            if (self::isError($candidate)) {
                return $candidate;
            }
            $cmp = self::compareValues($subject, $candidate);
            if (! self::isError($cmp) && $cmp === 0) {
                return self::asScalar($args[$i + 1]);
            }
            $i += 2;
        }
        if ($i < $argc) {
            return self::asScalar($args[$i]);
        }

        return self::makeError('#N/A', 'SWITCH: no case matched');
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnIfError(array $args): mixed
    {
        if (count($args) !== 2) {
            return self::makeError('#VALUE!', 'IFERROR requires 2 arguments');
        }
        $v = self::asScalar($args[0]);
        if (self::isError($v)) {
            return self::asScalar($args[1]);
        }

        return $v;
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnConcat(array $args): mixed
    {
        $flat = self::flattenAll($args);
        $err = self::firstError($flat);
        if ($err !== null) {
            return $err;
        }
        $out = '';
        foreach ($flat as $v) {
            $s = self::toStringValue($v);
            if (self::isError($s)) {
                return $s;
            }
            /** @var string $s */
            $out .= $s;
        }

        return $out;
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnLeft(array $args): mixed
    {
        $text = self::toStringValue(self::asScalar($args[0] ?? null));
        if (self::isError($text)) {
            return $text;
        }
        $nArg = count($args) >= 2 ? self::asScalarNumber($args[1]) : 1;
        if (self::isError($nArg)) {
            return $nArg;
        }
        if ((float) $nArg < 0) {
            return self::makeError('#VALUE!');
        }

        /** @var string $text */
        return mb_substr($text, 0, (int) floor((float) $nArg), 'UTF-8');
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnRight(array $args): mixed
    {
        $text = self::toStringValue(self::asScalar($args[0] ?? null));
        if (self::isError($text)) {
            return $text;
        }
        $nArg = count($args) >= 2 ? self::asScalarNumber($args[1]) : 1;
        if (self::isError($nArg)) {
            return $nArg;
        }
        if ((float) $nArg < 0) {
            return self::makeError('#VALUE!');
        }
        $n = (int) floor((float) $nArg);
        if ($n === 0) {
            return '';
        }

        /** @var string $text */
        return mb_substr($text, -$n, null, 'UTF-8');
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnMid(array $args): mixed
    {
        if (count($args) !== 3) {
            return self::makeError('#VALUE!', 'MID requires 3 arguments');
        }
        $text = self::toStringValue(self::asScalar($args[0]));
        if (self::isError($text)) {
            return $text;
        }
        $startN = self::asScalarNumber($args[1]);
        if (self::isError($startN)) {
            return $startN;
        }
        $lengthN = self::asScalarNumber($args[2]);
        if (self::isError($lengthN)) {
            return $lengthN;
        }
        if ((float) $startN < 1 || (float) $lengthN < 0) {
            return self::makeError('#VALUE!');
        }

        /** @var string $text */
        return mb_substr($text, ((int) floor((float) $startN)) - 1, (int) floor((float) $lengthN), 'UTF-8');
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnLen(array $args): mixed
    {
        $text = self::toStringValue(self::asScalar($args[0] ?? null));
        if (self::isError($text)) {
            return $text;
        }

        /** @var string $text */
        return intdiv(strlen(mb_convert_encoding($text, 'UTF-16LE', 'UTF-8')), 2);
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnTrim(array $args): mixed
    {
        $text = self::toStringValue(self::asScalar($args[0] ?? null));
        if (self::isError($text)) {
            return $text;
        }

        /** @var string $text */
        return trim(preg_replace('/\s+/u', ' ', $text) ?? $text);
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnUpper(array $args): mixed
    {
        $text = self::toStringValue(self::asScalar($args[0] ?? null));
        if (self::isError($text)) {
            return $text;
        }

        /** @var string $text */
        return mb_strtoupper($text, 'UTF-8');
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnLower(array $args): mixed
    {
        $text = self::toStringValue(self::asScalar($args[0] ?? null));
        if (self::isError($text)) {
            return $text;
        }

        /** @var string $text */
        return mb_strtolower($text, 'UTF-8');
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnSubstitute(array $args): mixed
    {
        $argc = count($args);
        if ($argc < 3 || $argc > 4) {
            return self::makeError('#VALUE!', 'SUBSTITUTE requires 3 or 4 arguments');
        }
        $text = self::toStringValue(self::asScalar($args[0]));
        if (self::isError($text)) {
            return $text;
        }
        $oldText = self::toStringValue(self::asScalar($args[1]));
        if (self::isError($oldText)) {
            return $oldText;
        }
        $newText = self::toStringValue(self::asScalar($args[2]));
        if (self::isError($newText)) {
            return $newText;
        }
        /** @var string $text */
        /** @var string $oldText */
        /** @var string $newText */
        if ($oldText === '') {
            return $text;
        }
        if ($argc === 3) {
            return str_replace($oldText, $newText, $text);
        }
        $instanceN = self::asScalarNumber($args[3]);
        if (self::isError($instanceN)) {
            return $instanceN;
        }
        if ((float) $instanceN < 1) {
            return self::makeError('#VALUE!');
        }
        $targetInstance = (int) floor((float) $instanceN);
        $count = 0;
        $idx = 0;
        $textLen = strlen($text);
        $oldLen = strlen($oldText);
        while ($idx <= $textLen) {
            $found = strpos($text, $oldText, $idx);
            if ($found === false) {
                break;
            }
            $count++;
            if ($count === $targetInstance) {
                return substr($text, 0, $found).$newText.substr($text, $found + $oldLen);
            }
            $idx = $found + $oldLen;
        }

        return $text;
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnRound(array $args): mixed
    {
        $n = self::asScalarNumber($args[0] ?? ['isRange' => false, 'value' => 0]);
        if (self::isError($n)) {
            return $n;
        }
        $digits = count($args) >= 2 ? self::asScalarNumber($args[1]) : 0;
        if (self::isError($digits)) {
            return $digits;
        }
        $f = 10.0 ** floor((float) $digits);
        // JS Math.round(x) rounds halves towards +infinity: floor(x + 0.5).
        $scaled = (float) $n * $f;
        $rounded = floor($scaled + 0.5) / $f;

        return self::normalizeNumber($rounded === -0.0 ? 0.0 : $rounded);
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnAbs(array $args): mixed
    {
        $n = self::asScalarNumber($args[0] ?? ['isRange' => false, 'value' => 0]);
        if (self::isError($n)) {
            return $n;
        }

        return self::normalizeNumber(abs((float) $n));
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnMod(array $args): mixed
    {
        if (count($args) !== 2) {
            return self::makeError('#VALUE!', 'MOD requires 2 arguments');
        }
        $a = self::asScalarNumber($args[0]);
        if (self::isError($a)) {
            return $a;
        }
        $b = self::asScalarNumber($args[1]);
        if (self::isError($b)) {
            return $b;
        }
        $af = (float) $a;
        $bf = (float) $b;
        if ($bf === 0.0) {
            return self::makeError('#DIV/0!');
        }

        return self::normalizeNumber($af - $bf * floor($af / $bf));
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnPower(array $args): mixed
    {
        if (count($args) !== 2) {
            return self::makeError('#VALUE!', 'POWER requires 2 arguments');
        }
        $a = self::asScalarNumber($args[0]);
        if (self::isError($a)) {
            return $a;
        }
        $b = self::asScalarNumber($args[1]);
        if (self::isError($b)) {
            return $b;
        }
        $r = ((float) $a) ** ((float) $b);
        if (! is_finite($r)) {
            return self::makeError('#NUM!');
        }

        return self::normalizeNumber($r);
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnSqrt(array $args): mixed
    {
        $n = self::asScalarNumber($args[0] ?? ['isRange' => false, 'value' => 0]);
        if (self::isError($n)) {
            return $n;
        }
        if ((float) $n < 0) {
            return self::makeError('#NUM!');
        }

        return self::normalizeNumber(sqrt((float) $n));
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnInt(array $args): mixed
    {
        $n = self::asScalarNumber($args[0] ?? ['isRange' => false, 'value' => 0]);
        if (self::isError($n)) {
            return $n;
        }

        return (int) floor((float) $n);
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnCeiling(array $args): mixed
    {
        $n = self::asScalarNumber($args[0] ?? ['isRange' => false, 'value' => 0]);
        if (self::isError($n)) {
            return $n;
        }
        $sig = count($args) >= 2 ? self::asScalarNumber($args[1]) : 1;
        if (self::isError($sig)) {
            return $sig;
        }
        $sigf = (float) $sig;
        if ($sigf === 0.0) {
            return 0;
        }

        return self::normalizeNumber(ceil((float) $n / $sigf) * $sigf);
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnFloor(array $args): mixed
    {
        $n = self::asScalarNumber($args[0] ?? ['isRange' => false, 'value' => 0]);
        if (self::isError($n)) {
            return $n;
        }
        $sig = count($args) >= 2 ? self::asScalarNumber($args[1]) : 1;
        if (self::isError($sig)) {
            return $sig;
        }
        $sigf = (float) $sig;
        if ($sigf === 0.0) {
            return self::makeError('#DIV/0!');
        }

        return self::normalizeNumber(floor((float) $n / $sigf) * $sigf);
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnDate(array $args): mixed
    {
        if (count($args) !== 3) {
            return self::makeError('#VALUE!', 'DATE requires 3 arguments');
        }
        $y = self::asScalarNumber($args[0]);
        if (self::isError($y)) {
            return $y;
        }
        $m = self::asScalarNumber($args[1]);
        if (self::isError($m)) {
            return $m;
        }
        $d = self::asScalarNumber($args[2]);
        if (self::isError($d)) {
            return $d;
        }
        $year = (int) floor((float) $y);
        if ($year < 100) {
            $year += 1900;
        }
        $month = (int) floor((float) $m);
        $day = (int) floor((float) $d);

        // Match JS Date.UTC(year, month-1, day) overflow behavior.
        return (new DateTimeImmutable('1970-01-01T00:00:00.000Z', new DateTimeZone('UTC')))
            ->setDate($year, 1, 1)
            ->modify(($month - 1).' months')
            ->modify(($day - 1).' days')
            ->setTime(0, 0, 0, 0);
    }

    /** @param callable():DateTimeInterface $nowFn */
    private static function fnToday(callable $nowFn): DateTimeImmutable
    {
        return DateTimeImmutable::createFromInterface($nowFn())
            ->setTimezone(new DateTimeZone('UTC'))
            ->setTime(0, 0, 0, 0);
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnDatePart(array $args, string $format): mixed
    {
        $v = self::asScalar($args[0] ?? null);
        if (self::isError($v)) {
            return $v;
        }
        if ($v instanceof DateTimeInterface) {
            $utc = DateTimeImmutable::createFromInterface($v)->setTimezone(new DateTimeZone('UTC'));

            return (int) $utc->format($format);
        }
        $n = self::toNumber($v);
        if (is_array($n)) {
            return $n;
        }

        return (int) self::serialToDate($n)->format($format);
    }

    /** @param list<array{isRange:bool,value:mixed}> $args */
    private static function fnDateDiff(array $args): mixed
    {
        if (count($args) !== 3) {
            return self::makeError('#VALUE!', 'DATEDIFF requires 3 arguments');
        }
        $startV = self::asScalar($args[0]);
        if (self::isError($startV)) {
            return $startV;
        }
        $endV = self::asScalar($args[1]);
        if (self::isError($endV)) {
            return $endV;
        }
        $unitV = self::asScalar($args[2]);
        if (self::isError($unitV)) {
            return $unitV;
        }
        if ($startV instanceof DateTimeInterface) {
            $start = DateTimeImmutable::createFromInterface($startV)->setTimezone(new DateTimeZone('UTC'));
        } else {
            $n = self::toNumber($startV);
            if (is_array($n)) {
                return $n;
            }
            $start = self::serialToDate($n);
        }
        if ($endV instanceof DateTimeInterface) {
            $end = DateTimeImmutable::createFromInterface($endV)->setTimezone(new DateTimeZone('UTC'));
        } else {
            $n = self::toNumber($endV);
            if (is_array($n)) {
                return $n;
            }
            $end = self::serialToDate($n);
        }

        $unit = strtoupper(is_scalar($unitV) ? (string) $unitV : '');
        $ms = self::epochMs($end) - self::epochMs($start);

        return match ($unit) {
            'D' => intdiv($ms, 86_400_000),
            'H' => intdiv($ms, 3_600_000),
            'MIN' => intdiv($ms, 60_000),
            'S' => intdiv($ms, 1000),
            'M' => ((int) $end->format('Y') - (int) $start->format('Y')) * 12
                + ((int) $end->format('n') - (int) $start->format('n'))
                - ((int) $end->format('j') < (int) $start->format('j') ? 1 : 0),
            'Y' => (static function (DateTimeImmutable $s, DateTimeImmutable $e): int {
                $years = (int) $e->format('Y') - (int) $s->format('Y');
                if (
                    (int) $e->format('n') < (int) $s->format('n')
                    || ((int) $e->format('n') === (int) $s->format('n') && (int) $e->format('j') < (int) $s->format('j'))
                ) {
                    $years--;
                }

                return $years;
            })($start, $end),
            default => self::makeError('#NUM!', "Unknown unit: {$unit}"),
        };
    }

    // --- Recursive-descent parser helpers ---

    /**
     * @param  list<Token>  $tokens
     * @return array<string,mixed>
     */
    private static function parseComparison(array $tokens, int &$pos): array
    {
        $left = self::parseConcat($tokens, $pos);
        while ($pos < count($tokens)) {
            $t = $tokens[$pos];
            if ($t['kind'] === 'op' && in_array($t['value'], ['=', '<>', '<', '<=', '>', '>='], true)) {
                $pos++;
                $right = self::parseConcat($tokens, $pos);
                $left = ['kind' => 'binary', 'op' => $t['value'], 'left' => $left, 'right' => $right];
            } else {
                break;
            }
        }

        return $left;
    }

    /**
     * @param  list<Token>  $tokens
     * @return array<string,mixed>
     */
    private static function parseConcat(array $tokens, int &$pos): array
    {
        $left = self::parseAddSub($tokens, $pos);
        while ($pos < count($tokens)) {
            $t = $tokens[$pos];
            if ($t['kind'] === 'op' && $t['value'] === '&') {
                $pos++;
                $right = self::parseAddSub($tokens, $pos);
                $left = ['kind' => 'binary', 'op' => '&', 'left' => $left, 'right' => $right];
            } else {
                break;
            }
        }

        return $left;
    }

    /**
     * @param  list<Token>  $tokens
     * @return array<string,mixed>
     */
    private static function parseAddSub(array $tokens, int &$pos): array
    {
        $left = self::parseMulDiv($tokens, $pos);
        while ($pos < count($tokens)) {
            $t = $tokens[$pos];
            if ($t['kind'] === 'op' && ($t['value'] === '+' || $t['value'] === '-')) {
                $pos++;
                $right = self::parseMulDiv($tokens, $pos);
                $left = ['kind' => 'binary', 'op' => $t['value'], 'left' => $left, 'right' => $right];
            } else {
                break;
            }
        }

        return $left;
    }

    /**
     * @param  list<Token>  $tokens
     * @return array<string,mixed>
     */
    private static function parseMulDiv(array $tokens, int &$pos): array
    {
        $left = self::parsePower($tokens, $pos);
        while ($pos < count($tokens)) {
            $t = $tokens[$pos];
            if ($t['kind'] === 'op' && ($t['value'] === '*' || $t['value'] === '/')) {
                $pos++;
                $right = self::parsePower($tokens, $pos);
                $left = ['kind' => 'binary', 'op' => $t['value'], 'left' => $left, 'right' => $right];
            } else {
                break;
            }
        }

        return $left;
    }

    /**
     * @param  list<Token>  $tokens
     * @return array<string,mixed>
     */
    private static function parsePower(array $tokens, int &$pos): array
    {
        $left = self::parsePercent($tokens, $pos);
        if ($pos < count($tokens) && $tokens[$pos]['kind'] === 'op' && $tokens[$pos]['value'] === '^') {
            $pos++;
            $right = self::parsePower($tokens, $pos);

            return ['kind' => 'binary', 'op' => '^', 'left' => $left, 'right' => $right];
        }

        return $left;
    }

    /**
     * @param  list<Token>  $tokens
     * @return array<string,mixed>
     */
    private static function parsePercent(array $tokens, int &$pos): array
    {
        $operand = self::parseUnary($tokens, $pos);
        if ($pos < count($tokens) && $tokens[$pos]['kind'] === 'op' && $tokens[$pos]['value'] === '%') {
            $pos++;

            return ['kind' => 'unary', 'op' => '%', 'operand' => $operand];
        }

        return $operand;
    }

    /**
     * @param  list<Token>  $tokens
     * @return array<string,mixed>
     */
    private static function parseUnary(array $tokens, int &$pos): array
    {
        if ($pos < count($tokens) && $tokens[$pos]['kind'] === 'op' && ($tokens[$pos]['value'] === '+' || $tokens[$pos]['value'] === '-')) {
            $op = $tokens[$pos]['value'];
            $pos++;
            $operand = self::parseUnary($tokens, $pos);

            return ['kind' => 'unary', 'op' => $op, 'operand' => $operand];
        }

        return self::parsePrimary($tokens, $pos);
    }

    /**
     * @param  list<Token>  $tokens
     * @return array<string,mixed>
     */
    private static function parsePrimary(array $tokens, int &$pos): array
    {
        if ($pos >= count($tokens)) {
            throw new RuntimeException('Unexpected end of formula');
        }
        $t = $tokens[$pos++];

        switch ($t['kind']) {
            case 'number':
                return ['kind' => 'number', 'value' => self::normalizeNumber((float) $t['value'])];
            case 'string':
                return ['kind' => 'string', 'value' => $t['value']];
            case 'boolean':
                return ['kind' => 'boolean', 'value' => $t['value'] === 'TRUE'];
            case 'error':
                return ['kind' => 'errorLiteral', 'code' => $t['errorCode'] ?? $t['value']];
            case 'reference':
                $coord = self::parseCellReference($t['value']);
                if ($coord === null) {
                    throw new RuntimeException("Invalid reference '{$t['value']}' at position {$t['position']}");
                }

                return ['kind' => 'reference', 'coord' => $coord, 'text' => $t['value']];
            case 'range':
                $range = self::parseCellRange($t['value']);
                if ($range === null) {
                    throw new RuntimeException("Invalid range '{$t['value']}' at position {$t['position']}");
                }

                return ['kind' => 'range', 'range' => $range, 'text' => $t['value']];
            case 'identifier':
                if ($pos < count($tokens) && $tokens[$pos]['kind'] === 'lparen') {
                    $pos++;
                    $args = [];
                    if ($pos < count($tokens) && $tokens[$pos]['kind'] !== 'rparen') {
                        $args[] = self::parseComparison($tokens, $pos);
                        while ($pos < count($tokens) && $tokens[$pos]['kind'] === 'comma') {
                            $pos++;
                            $args[] = self::parseComparison($tokens, $pos);
                        }
                    }
                    if ($pos >= count($tokens)) {
                        throw new RuntimeException('Unexpected end of formula');
                    }
                    $close = $tokens[$pos++];
                    if ($close['kind'] !== 'rparen') {
                        throw new RuntimeException("Expected ')' at position {$close['position']}");
                    }

                    return ['kind' => 'call', 'name' => strtoupper($t['value']), 'args' => $args];
                }

                return ['kind' => 'call', 'name' => strtoupper($t['value']), 'args' => []];
            case 'lparen':
                $inner = self::parseComparison($tokens, $pos);
                if ($pos >= count($tokens)) {
                    throw new RuntimeException('Unexpected end of formula');
                }
                $close = $tokens[$pos++];
                if ($close['kind'] !== 'rparen') {
                    throw new RuntimeException("Expected ')' at position {$close['position']}");
                }

                return $inner;
            default:
                throw new RuntimeException("Unexpected token '{$t['value']}' at position {$t['position']}");
        }
    }

    /**
     * @param  array<string,mixed>  $node
     * @return list<CellCoord>
     */
    private static function walkRefs(array $node): array
    {
        $acc = [];
        switch ($node['kind'] ?? '') {
            case 'reference':
                $coord = $node['coord'];
                if (is_array($coord) && isset($coord['col'], $coord['row'])) {
                    $acc[] = ['col' => (int) $coord['col'], 'row' => (int) $coord['row']];
                }
                break;
            case 'range':
                foreach (self::iterateRange($node['range']) as $c) {
                    $acc[] = $c;
                }
                break;
            case 'unary':
                $acc = self::walkRefs($node['operand']);
                break;
            case 'binary':
                $acc = [...self::walkRefs($node['left']), ...self::walkRefs($node['right'])];
                break;
            case 'call':
                foreach ($node['args'] as $a) {
                    foreach (self::walkRefs($a) as $c) {
                        $acc[] = $c;
                    }
                }
                break;
        }

        return $acc;
    }

    private static function isDigit(string $ch): bool
    {
        return $ch >= '0' && $ch <= '9';
    }

    private static function isLetter(string $ch): bool
    {
        return ($ch >= 'A' && $ch <= 'Z') || ($ch >= 'a' && $ch <= 'z');
    }

    private static function epochMs(DateTimeInterface $date): int
    {
        $utc = DateTimeImmutable::createFromInterface($date)->setTimezone(new DateTimeZone('UTC'));

        return ((int) $utc->format('U')) * 1000 + (int) $utc->format('v');
    }

    private static function fromEpochMs(int $ms): DateTimeImmutable
    {
        $sec = intdiv($ms, 1000);
        $rem = $ms % 1000;
        if ($rem < 0) {
            $rem += 1000;
            $sec--;
        }
        $date = DateTimeImmutable::createFromFormat('U', (string) $sec, new DateTimeZone('UTC'));
        if ($date === false) {
            throw new RuntimeException('Failed to construct UTC DateTimeImmutable from epoch ms');
        }
        if ($rem === 0) {
            return $date;
        }
        $us = $rem * 1000;

        return $date->modify("+{$us} microseconds");
    }

    private static function normalizeNumber(int|float $n): int|float
    {
        if (is_int($n)) {
            return $n;
        }
        if ($n === -0.0) {
            return 0;
        }
        if (is_finite($n) && floor($n) === $n && $n >= PHP_INT_MIN && $n <= PHP_INT_MAX) {
            return (int) $n;
        }

        return $n;
    }
}
