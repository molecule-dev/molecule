<?php

declare(strict_types=1);

namespace Molecule\AI;

use RuntimeException;
use Throwable;

final class SafeConditionEvaluator
{
    /** @var array<string,true> */
    private const array BLOCKED_KEYS = [
        '__proto__' => true,
        'constructor' => true,
        'prototype' => true,
    ];

    /** @param array<string,mixed> $context */
    public static function evaluate(string $expression, array $context): bool
    {
        try {
            $tokens = self::tokenize($expression);
            $pos = 0;
            $val = self::parseOr($tokens, $pos, $context);
            if ($pos !== count($tokens)) {
                return false;
            }

            return self::truthy($val);
        } catch (Throwable) {
            return false;
        }
    }

    /** @return list<array{t:string,v:mixed}> */
    private static function tokenize(string $src): array
    {
        $tokens = [];
        $i = 0;
        $n = strlen($src);
        while ($i < $n) {
            $c = $src[$i];
            if ($c === ' ' || $c === "\t" || $c === "\n" || $c === "\r") {
                $i++;

                continue;
            }
            if ($c === '"' || $c === "'") {
                $quote = $c;
                $i++;
                $s = '';
                while ($i < $n && $src[$i] !== $quote) {
                    if ($src[$i] === '\\' && $i + 1 < $n) {
                        $esc = $src[$i + 1];
                        $s .= match ($esc) {
                            'n' => "\n",
                            't' => "\t",
                            'r' => "\r",
                            default => $esc,
                        };
                        $i += 2;
                    } else {
                        $s .= $src[$i];
                        $i++;
                    }
                }
                if ($i >= $n) {
                    throw new RuntimeException('Unterminated string literal');
                }
                $i++;
                $tokens[] = ['t' => 'str', 'v' => $s];

                continue;
            }
            if ($c >= '0' && $c <= '9') {
                $num = '';
                while ($i < $n && (($src[$i] >= '0' && $src[$i] <= '9') || $src[$i] === '.')) {
                    $num .= $src[$i];
                    $i++;
                }
                $tokens[] = ['t' => 'num', 'v' => str_contains($num, '.') ? (float) $num : (int) $num];

                continue;
            }
            if (($c >= 'a' && $c <= 'z') || ($c >= 'A' && $c <= 'Z') || $c === '_') {
                $id = '';
                while ($i < $n && (($src[$i] >= 'a' && $src[$i] <= 'z') || ($src[$i] >= 'A' && $src[$i] <= 'Z') || ($src[$i] >= '0' && $src[$i] <= '9') || $src[$i] === '_')) {
                    $id .= $src[$i];
                    $i++;
                }
                $tokens[] = ['t' => 'id', 'v' => $id];

                continue;
            }
            $three = substr($src, $i, 3);
            if ($three === '===' || $three === '!==') {
                $tokens[] = ['t' => 'op', 'v' => $three];
                $i += 3;

                continue;
            }
            $two = substr($src, $i, 2);
            if (in_array($two, ['==', '!=', '>=', '<=', '&&', '||'], true)) {
                $tokens[] = ['t' => 'op', 'v' => $two];
                $i += 2;

                continue;
            }
            if (str_contains('<>!().[]$-', $c)) {
                $tokens[] = ['t' => 'op', 'v' => $c];
                $i++;

                continue;
            }
            throw new RuntimeException("Unexpected character in expression: {$c}");
        }

        return $tokens;
    }

    /**
     * @param  list<array{t:string,v:mixed}>  $tokens
     * @param  array<string,mixed>  $ctx
     */
    private static function parseOr(array $tokens, int &$p, array $ctx): mixed
    {
        $left = self::parseAnd($tokens, $p, $ctx);
        while (self::isOp($tokens, $p, '||')) {
            $p++;
            $right = self::parseAnd($tokens, $p, $ctx);
            $left = self::truthy($left) ? $left : $right;
        }

        return $left;
    }

    /**
     * @param  list<array{t:string,v:mixed}>  $tokens
     * @param  array<string,mixed>  $ctx
     */
    private static function parseAnd(array $tokens, int &$p, array $ctx): mixed
    {
        $left = self::parseEquality($tokens, $p, $ctx);
        while (self::isOp($tokens, $p, '&&')) {
            $p++;
            $right = self::parseEquality($tokens, $p, $ctx);
            $left = self::truthy($left) ? $right : $left;
        }

        return $left;
    }

    /**
     * @param  list<array{t:string,v:mixed}>  $tokens
     * @param  array<string,mixed>  $ctx
     */
    private static function parseEquality(array $tokens, int &$p, array $ctx): mixed
    {
        $left = self::parseRelational($tokens, $p, $ctx);
        while (self::isOp($tokens, $p, '===') || self::isOp($tokens, $p, '!==') || self::isOp($tokens, $p, '==') || self::isOp($tokens, $p, '!=')) {
            $op = (string) $tokens[$p]['v'];
            $p++;
            $right = self::parseRelational($tokens, $p, $ctx);
            $left = match ($op) {
                '===' => self::strictEq($left, $right),
                '!==' => ! self::strictEq($left, $right),
                '==' => self::looseEq($left, $right),
                default => ! self::looseEq($left, $right),
            };
        }

        return $left;
    }

    /**
     * @param  list<array{t:string,v:mixed}>  $tokens
     * @param  array<string,mixed>  $ctx
     */
    private static function parseRelational(array $tokens, int &$p, array $ctx): mixed
    {
        $left = self::parseUnary($tokens, $p, $ctx);
        while (self::isOp($tokens, $p, '>=') || self::isOp($tokens, $p, '<=') || self::isOp($tokens, $p, '>') || self::isOp($tokens, $p, '<')) {
            $op = (string) $tokens[$p]['v'];
            $p++;
            $right = self::parseUnary($tokens, $p, $ctx);
            if ($left === null || $right === null) {
                $left = false;

                continue;
            }
            $left = match ($op) {
                '>=' => $left >= $right,
                '<=' => $left <= $right,
                '>' => $left > $right,
                default => $left < $right,
            };
        }

        return $left;
    }

    /**
     * @param  list<array{t:string,v:mixed}>  $tokens
     * @param  array<string,mixed>  $ctx
     */
    private static function parseUnary(array $tokens, int &$p, array $ctx): mixed
    {
        if (self::isOp($tokens, $p, '!')) {
            $p++;

            return ! self::truthy(self::parseUnary($tokens, $p, $ctx));
        }
        if (self::isOp($tokens, $p, '-')) {
            $p++;
            $val = self::parseUnary($tokens, $p, $ctx);

            return is_numeric($val) ? -$val : NAN;
        }

        return self::parsePrimary($tokens, $p, $ctx);
    }

    /**
     * @param  list<array{t:string,v:mixed}>  $tokens
     * @param  array<string,mixed>  $ctx
     */
    private static function parsePrimary(array $tokens, int &$p, array $ctx): mixed
    {
        if (! isset($tokens[$p])) {
            throw new RuntimeException('Unexpected end of expression');
        }
        $tok = $tokens[$p];
        if (self::isOp($tokens, $p, '(')) {
            $p++;
            $inner = self::parseOr($tokens, $p, $ctx);
            if (! self::isOp($tokens, $p, ')')) {
                throw new RuntimeException("Expected ')'");
            }
            $p++;

            return $inner;
        }
        if (self::isOp($tokens, $p, '$')) {
            return self::parsePath($tokens, $p, $ctx);
        }
        if ($tok['t'] === 'num' || $tok['t'] === 'str') {
            $p++;

            return $tok['v'];
        }
        if ($tok['t'] === 'id') {
            $p++;

            return match ($tok['v']) {
                'true' => true,
                'false' => false,
                'null', 'undefined' => null,
                default => throw new RuntimeException('Unknown identifier: '.(string) $tok['v']),
            };
        }
        throw new RuntimeException('Unexpected token');
    }

    /**
     * @param  list<array{t:string,v:mixed}>  $tokens
     * @param  array<string,mixed>  $ctx
     */
    private static function parsePath(array $tokens, int &$p, array $ctx): mixed
    {
        $p++;
        $cur = $ctx;
        while (true) {
            if (self::isOp($tokens, $p, '.')) {
                $p++;
                if (! isset($tokens[$p]) || $tokens[$p]['t'] !== 'id') {
                    throw new RuntimeException('Expected property name');
                }
                $key = (string) $tokens[$p]['v'];
                $p++;
                $cur = self::safeMember($cur, $key);
            } elseif (self::isOp($tokens, $p, '[')) {
                $p++;
                $key = self::parseOr($tokens, $p, $ctx);
                if (! self::isOp($tokens, $p, ']')) {
                    throw new RuntimeException("Expected ']'");
                }
                $p++;
                $cur = self::safeMember($cur, (string) $key);
            } else {
                break;
            }
        }

        return $cur;
    }

    private static function safeMember(mixed $obj, string $key): mixed
    {
        if ($obj === null || isset(self::BLOCKED_KEYS[$key])) {
            return null;
        }
        if (is_array($obj)) {
            if ($key === 'length' && array_is_list($obj)) {
                return count($obj);
            }
            if (ctype_digit($key) && array_key_exists((int) $key, $obj)) {
                return $obj[(int) $key];
            }

            return $obj[$key] ?? null;
        }
        if (is_string($obj)) {
            if ($key === 'length') {
                return mb_strlen($obj);
            }

            return ctype_digit($key) ? ($obj[(int) $key] ?? null) : null;
        }

        return null;
    }

    /** @param list<array{t:string,v:mixed}> $tokens */
    private static function isOp(array $tokens, int $p, string $op): bool
    {
        return isset($tokens[$p]) && $tokens[$p]['t'] === 'op' && $tokens[$p]['v'] === $op;
    }

    private static function strictEq(mixed $a, mixed $b): bool
    {
        if ((is_int($a) || is_float($a)) && (is_int($b) || is_float($b))) {
            return (float) $a === (float) $b;
        }

        return $a === $b;
    }

    private static function looseEq(mixed $a, mixed $b): bool
    {
        if ($a === null || $b === null) {
            return $a === null && $b === null;
        }
        if (is_bool($a)) {
            return self::looseEq($a ? 1 : 0, $b);
        }
        if (is_bool($b)) {
            return self::looseEq($a, $b ? 1 : 0);
        }
        if ((is_int($a) || is_float($a)) && is_string($b)) {
            return is_numeric(trim($b)) ? (float) $a === (float) trim($b) : (trim($b) === '' && (float) $a === 0.0);
        }
        if (is_string($a) && (is_int($b) || is_float($b))) {
            return is_numeric(trim($a)) ? (float) trim($a) === (float) $b : (trim($a) === '' && (float) $b === 0.0);
        }

        return self::strictEq($a, $b);
    }

    private static function truthy(mixed $v): bool
    {
        if ($v === null || $v === false || $v === 0 || $v === 0.0 || $v === '') {
            return false;
        }
        if (is_float($v) && is_nan($v)) {
            return false;
        }

        return true;
    }
}
