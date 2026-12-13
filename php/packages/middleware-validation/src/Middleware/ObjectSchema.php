<?php

declare(strict_types=1);

namespace Molecule\Middleware;

final class ObjectSchema
{
    private static function received(mixed $value): string
    {
        return match (true) {
            $value === null => 'null',is_bool($value) => 'boolean',is_int($value) || is_float($value) => 'number',is_string($value) => 'string',is_array($value) && array_is_list($value) => 'array',default => 'object'
        };
    }

    /** @param array<string,array<mixed>> $schema
     * @param array<string,mixed> $input
     * @return array<string,mixed> */
    public static function parse(array $schema, array $input, bool $query = false): array
    {
        $errors = [];
        $data = [];
        foreach ($schema as $field => $rule) {
            $type = $rule[0];
            $present = array_key_exists($field, $input);
            if (! $present && ! ($rule['required'] ?? false)) {
                continue;
            }
            $value = $input[$field] ?? null;
            $received = $present ? self::received($value) : 'undefined';
            $issue = static function (string $code, string $message) use ($field, &$errors): void {
                $errors[] = compact('field', 'message', 'code');
            };
            if ($type === 'enum') {
                if (! in_array($value, $rule[1], true)) {
                    $issue('invalid_value', 'Invalid option: expected one of "'.implode('"|"', $rule[1]).'"');
                }
            } elseif ($type === 'number') {
                if ($query && is_string($value)) {
                    if (trim($value) === '') {
                        $value = 0;
                    } elseif (is_numeric($value)) {
                        $value = (float) $value;
                    } else {
                        $received = 'NaN';
                    }
                }
                if (! is_int($value) && ! is_float($value)) {
                    $issue('invalid_type', "Invalid input: expected number, received $received");
                } elseif ((float) $value !== floor($value)) {
                    $issue('invalid_type', 'Invalid input: expected int, received number');
                } else {
                    $value = (int) $value;
                    if ($value < $rule[1]) {
                        $issue('too_small', "Too small: expected number to be >={$rule[1]}");
                    }
                    if (isset($rule[2]) && $value > $rule[2]) {
                        $issue('too_big', "Too big: expected number to be <={$rule[2]}");
                    }
                }
            } elseif ($type !== 'any' && $type !== $received) {
                $issue('invalid_type', "Invalid input: expected $type, received $received");
            } elseif ($type === 'string' && is_string($value)) {
                $length = ($rule['codepoints'] ?? false) ? mb_strlen($value, 'UTF-8') : intdiv(strlen(mb_convert_encoding($value, 'UTF-16LE', 'UTF-8')), 2);
                if (isset($rule[1]) && $length < $rule[1]) {
                    $issue('too_small', "Too small: expected string to have >={$rule[1]} characters");
                }
                if (isset($rule[2]) && $length > $rule[2]) {
                    $issue('too_big', "Too big: expected string to have <={$rule[2]} characters");
                }
                if (isset($rule['pattern']) && ! preg_match($rule['pattern'], $value)) {
                    $issue('invalid_format', 'Invalid string: must match pattern '.$rule['pattern']);
                }
                if (isset($rule['uuid'])) {
                    try {
                        Validation::idParamSchema(['id' => $value]);
                    } catch (InvalidFields) {
                        $issue('invalid_format', 'Invalid UUID');
                    }
                }
            }
            $data[$field] = $value;
        }
        if ($errors) {
            throw new InvalidFields($errors);
        }

        return $data;
    }
}
