<?php

declare(strict_types=1);

namespace Molecule;

use Molecule\Middleware\InvalidFields;
use Molecule\Middleware\Validation;

final class TaskInput
{
    /** @var list<array{field:string,message:string,code:string}> */
    private array $issues = [];

    private function issue(string $field, string $message, string $code): void
    {
        $this->issues[] = compact('field', 'message', 'code');
    }

    /** @param array<mixed> $data
     * @return array<string,mixed> */
    public function parse(array $data, string $mode): array
    {
        $this->issues = [];
        if ($mode === 'reorder') {
            $items = $data['tasks'] ?? null;
            if (! is_array($items) || ! array_is_list($items)) {
                $this->type('tasks', 'array', $items, array_key_exists('tasks', $data));
            } elseif (! $items) {
                $this->issue('tasks', 'Too small: expected array to have >=1 items', 'too_small');
            } else {
                foreach ($items as $i => $item) {
                    if (! is_array($item)) {
                        $this->type("tasks.$i", 'object', $item, true);

                        continue;
                    }
                    $this->fields($item, ['id' => 'uuid', 'position' => 'number'], ['id', 'position'], "tasks.$i.");
                }
            }
            $out = ['tasks' => $items];
        } elseif ($mode === 'list') {
            $out = $this->fields($data, ['parent_id' => '?uuid', 'completed' => 'flag', 'due_date' => 'date', 'filter' => 'filter', 'limit' => 'int:1:500', 'offset' => 'int:0'], []);
        } else {
            $fields = ['title' => 'string:1:1000', 'description' => 'string:0:10000', 'parent_id' => '?uuid', 'priority' => 'int:1:4', 'due_date' => '?date', 'due_time' => '?string', 'recurrence_rule' => '?string', 'position' => 'number'];
            if ($mode === 'update') {
                $fields['is_completed'] = 'boolean';
            }
            $out = $this->fields($data, $fields, $mode === 'create' ? ['title'] : []);
        }
        if ($this->issues) {
            throw new InvalidFields($this->issues);
        }

        return $out;
    }

    private function type(string $field, string $expected, mixed $value, bool $present): void
    {
        $got = match (true) {
            ! $present => 'undefined',$value === null => 'null',is_bool($value) => 'boolean',is_string($value) => 'string',is_int($value),is_float($value) => 'number',is_array($value) && array_is_list($value) => 'array',default => 'object'
        };
        $this->issue($field, "Invalid input: expected $expected, received $got", 'invalid_type');
    }

    /** @param array<mixed> $data
     * @param array<string,string> $fields
     * @param list<string> $required
     * @return array<string,mixed> */
    private function fields(array $data, array $fields, array $required, string $prefix = ''): array
    {
        $out = [];
        foreach ($fields as $key => $rule) {
            $field = $prefix.$key;
            $present = array_key_exists($key, $data);
            if (! $present && ! in_array($key, $required, true)) {
                continue;
            }
            $v = $data[$key] ?? null;
            if ($v === null && str_starts_with($rule, '?')) {
                $out[$key] = null;

                continue;
            }
            $parts = explode(':', ltrim($rule, '?'));
            $type = $parts[0];
            if ($type === 'flag') {
                $token = is_string($v) ? strtolower($v) : '';
                if (in_array($token, ['true', '1', 'yes', 'on', 'y', 'enabled'], true)) {
                    $v = true;
                }
                if (in_array($token, ['false', '0', 'no', 'off', 'n', 'disabled'], true)) {
                    $v = false;
                }
                if (! is_bool($v)) {
                    $this->issue($field, 'Invalid input', 'invalid_union');
                }
            } elseif ($type === 'filter') {
                if (! in_array($v, ['today', 'upcoming'], true)) {
                    $this->issue($field, 'Invalid option: expected one of "today"|"upcoming"', 'invalid_value');
                }
            } elseif ($type === 'boolean') {
                if (! is_bool($v)) {
                    $this->type($field, 'boolean', $v, $present);
                }
            } elseif ($type === 'number' || $type === 'int') {
                if (in_array($key, ['limit', 'offset'], true) && is_string($v)) {
                    if (trim($v) === '') {
                        $v = 0;
                    } elseif (is_numeric($v)) {
                        $v = (float) $v;
                    } else {
                        $this->issue($field, 'Invalid input: expected number, received NaN', 'invalid_type');

                        continue;
                    }
                }
                if (! is_float($v) && ! is_int($v)) {
                    $this->type($field, 'number', $v, $present);
                } elseif ($type === 'int') {
                    if ((float) (int) $v !== (float) $v) {
                        $this->type($field, 'int', $v, true);
                    } elseif ($v < (int) $parts[1]) {
                        $this->issue($field, 'Too small: expected number to be >='.$parts[1], 'too_small');
                    } elseif (isset($parts[2]) && $v > (int) $parts[2]) {
                        $this->issue($field, 'Too big: expected number to be <='.$parts[2], 'too_big');
                    }
                    $v = (int) $v;
                }
            } elseif (! is_string($v)) {
                $this->type($field, 'string', $v, $present);
            } elseif ($type === 'uuid') {
                try {
                    Validation::idParamSchema(['id' => $v]);
                } catch (InvalidFields) {
                    $this->issue($field, 'Invalid UUID', 'invalid_format');
                }
            } elseif ($type === 'date') {
                if (preg_match('/^(\d{4})-(\d\d)-(\d\d)$/D', $v, $m) ? ((int) $m[1] < 100 || ! checkdate((int) $m[2], (int) $m[3], (int) $m[1])) : (! preg_match('/\d/', $v) || strtotime($v) === false)) {
                    $this->issue($field, 'Invalid date', 'custom');
                }
            } elseif (isset($parts[2])) {
                $n = intdiv(strlen(mb_convert_encoding($v, 'UTF-16LE', 'UTF-8')), 2);
                if ($n < (int) $parts[1]) {
                    $this->issue($field, "Too small: expected string to have >={$parts[1]} characters", 'too_small');
                }
                if ($n > (int) $parts[2]) {
                    $this->issue($field, "Too big: expected string to have <={$parts[2]} characters", 'too_big');
                }
            }
            $out[$key] = $v;
        }

        return $out;
    }
}
