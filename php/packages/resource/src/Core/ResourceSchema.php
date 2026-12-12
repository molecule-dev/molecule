<?php

declare(strict_types=1);

namespace Molecule\Core;

use DateTimeImmutable;
use Molecule\Contracts\ValidationSchema;
use Molecule\Utilities\Validation;
use RuntimeException;
use Throwable;

/**
 * Composable schema validator matching `@molecule/api-resource`'s Zod-backed schema exports.
 *
 * @phpstan-type Issue array{path:list<int|string>,message:string}
 * @phpstan-type ParseResult array{success:true,data:mixed}|array{success:false,error:array{issues:list<Issue>}}
 * @phpstan-type FieldSpec array<string,mixed>
 */
final readonly class ResourceSchema implements ValidationSchema
{
    /**
     * @param  array<string,FieldSpec>  $shape
     * @param  (\Closure(mixed):ParseResult)|null  $customValidator
     */
    private function __construct(
        private array $shape = [],
        private ?\Closure $customValidator = null,
    ) {}

    /** @param array<string,FieldSpec> $shape */
    public static function object(array $shape): self
    {
        return new self($shape);
    }

    public static function basePropsSchema(): self
    {
        return self::object([
            'id' => ['type' => 'uuid'],
            'createdAt' => ['type' => 'datetime'],
            'updatedAt' => ['type' => 'datetime'],
        ]);
    }

    public static function idParamSchema(): self
    {
        return self::object([
            'id' => ['type' => 'string', 'min' => 1],
        ]);
    }

    public static function querySchema(): self
    {
        $timestampFilter = self::object([
            'createdAt' => ['type' => 'string', 'optional' => true],
            'updatedAt' => ['type' => 'string', 'optional' => true],
        ]);

        return self::object([
            'limit' => ['type' => 'coerce_number', 'min' => 1, 'max' => 10000, 'default' => 100],
            'orderBy' => ['type' => 'enum', 'values' => ['createdAt', 'updatedAt'], 'default' => 'updatedAt'],
            'orderDirection' => ['type' => 'enum', 'values' => ['asc', 'desc'], 'default' => 'desc'],
            'before' => ['type' => 'schema', 'schema' => $timestampFilter, 'optional' => true],
            'after' => ['type' => 'schema', 'schema' => $timestampFilter, 'optional' => true],
        ]);
    }

    public static function responseSchema(ValidationSchema $propsSchema): self
    {
        return new self([], static function (mixed $data) use ($propsSchema): array {
            if (! is_array($data) || ($data !== [] && array_is_list($data))) {
                return ['success' => false, 'error' => ['issues' => [['path' => [], 'message' => 'Invalid input: expected object']]]];
            }
            $issues = [];
            $status = $data['statusCode'] ?? null;
            if (! is_int($status) && ! is_float($status)) {
                $issues[] = ['path' => ['statusCode'], 'message' => 'Invalid input: expected number'];
            }
            if (! array_key_exists('body', $data)) {
                $issues[] = ['path' => ['body'], 'message' => 'Required'];
            } else {
                $body = $data['body'];
                $bodyValid = false;
                $parsedBody = $body;
                if (is_array($body) && array_is_list($body)) {
                    $items = [];
                    $allOk = true;
                    foreach ($body as $item) {
                        $res = $propsSchema->safeParse($item);
                        if (! $res['success']) {
                            $allOk = false;
                            break;
                        }
                        $items[] = $res['data'];
                    }
                    if ($allOk) {
                        $bodyValid = true;
                        $parsedBody = $items;
                    }
                }
                if (! $bodyValid && is_array($body) && ($body === [] || ! array_is_list($body))) {
                    $objOk = true;
                    $outObj = [];
                    if (array_key_exists('props', $body) && $body['props'] !== null) {
                        $res = $propsSchema->safeParse($body['props']);
                        if ($res['success']) {
                            $outObj['props'] = $res['data'];
                        } else {
                            $objOk = false;
                        }
                    }
                    if (array_key_exists('error', $body) && $body['error'] !== null) {
                        if (is_string($body['error'])) {
                            $outObj['error'] = $body['error'];
                        } else {
                            $objOk = false;
                        }
                    }
                    if ($objOk) {
                        $bodyValid = true;
                        $parsedBody = $outObj;
                    }
                }
                if (! $bodyValid) {
                    $issues[] = ['path' => ['body'], 'message' => 'Invalid input'];
                }
            }
            if ($issues !== []) {
                return ['success' => false, 'error' => ['issues' => $issues]];
            }

            return ['success' => true, 'data' => ['statusCode' => $status, 'body' => $parsedBody ?? $data['body']]];
        });
    }

    public static function resourceSchema(): self
    {
        return self::object([
            'name' => ['type' => 'string'],
            'tableName' => ['type' => 'string'],
            'schema' => ['type' => 'any', 'optional' => true],
        ]);
    }

    /** @param array<string,FieldSpec> $extra */
    public function extend(array $extra): self
    {
        return new self(array_merge($this->shape, $extra));
    }

    public function partial(): self
    {
        $shape = [];
        foreach ($this->shape as $key => $rule) {
            $rule['optional'] = true;
            $shape[$key] = $rule;
        }

        return new self($shape);
    }

    /** @param list<string> $keys */
    public function pick(array $keys): self
    {
        $shape = [];
        foreach ($keys as $key) {
            if (array_key_exists($key, $this->shape)) {
                $shape[$key] = $this->shape[$key];
            }
        }

        return new self($shape);
    }

    /** @return array<string,FieldSpec> */
    public function shape(): array
    {
        return $this->shape;
    }

    public static function validate(ValidationSchema $schema, mixed $data): mixed
    {
        $result = $schema->safeParse($data);
        if (! $result['success']) {
            $errors = implode(
                ', ',
                array_map(
                    static fn (array $e): string => implode('.', $e['path']).': '.$e['message'],
                    $result['error']['issues'],
                ),
            );
            throw new RuntimeException("Validation failed: {$errors}");
        }

        return $result['data'];
    }

    /** @return ParseResult */
    public static function safeParseSchema(ValidationSchema $schema, mixed $data): array
    {
        return $schema->safeParse($data);
    }

    public static function makePartial(self $schema): self
    {
        return $schema->partial();
    }

    /** @param list<string> $keys */
    public static function pickKeys(self $schema, array $keys): self
    {
        return $schema->pick($keys);
    }

    /** @return ParseResult */
    public function safeParse(mixed $data): array
    {
        if ($this->customValidator !== null) {
            return ($this->customValidator)($data);
        }

        if (! is_array($data) || ($data !== [] && array_is_list($data))) {
            return [
                'success' => false,
                'error' => ['issues' => [['path' => [], 'message' => 'Invalid input: expected object, received '.self::typeOf($data)]]],
            ];
        }

        $issues = [];
        $parsed = [];
        foreach ($this->shape as $field => $rule) {
            $present = array_key_exists($field, $data) && $data[$field] !== null;
            if (! $present) {
                if (array_key_exists('default', $rule)) {
                    $parsed[$field] = $rule['default'];

                    continue;
                }
                if (! empty($rule['optional'])) {
                    continue;
                }
                $expected = self::expectedTypeName($rule);
                $received = array_key_exists($field, $data) ? 'null' : 'undefined';
                $issues[] = ['path' => [$field], 'message' => "Invalid input: expected {$expected}, received {$received}"];

                continue;
            }

            $value = $data[$field];
            $fieldIssues = [];
            $outValue = self::parseField($rule, $value, [$field], $fieldIssues);
            if ($fieldIssues !== []) {
                array_push($issues, ...$fieldIssues);
            } else {
                $parsed[$field] = $outValue;
            }
        }

        if ($issues !== []) {
            return ['success' => false, 'error' => ['issues' => $issues]];
        }

        return ['success' => true, 'data' => $parsed];
    }

    public function parse(mixed $data): mixed
    {
        return self::validate($this, $data);
    }

    /**
     * @param  FieldSpec  $rule
     * @param  list<int|string>  $path
     * @param  list<Issue>  $issues
     */
    private static function parseField(array $rule, mixed $value, array $path, array &$issues): mixed
    {
        $type = $rule['type'] ?? 'any';

        if ($type === 'any') {
            return $value;
        }

        if ($type === 'schema' && ($rule['schema'] ?? null) instanceof ValidationSchema) {
            $sub = $rule['schema']->safeParse($value);
            if (! $sub['success']) {
                foreach ($sub['error']['issues'] as $issue) {
                    $issues[] = ['path' => array_merge($path, $issue['path']), 'message' => $issue['message']];
                }

                return null;
            }

            return $sub['data'];
        }

        if ($type === 'enum') {
            /** @var list<string> $allowed */
            $allowed = $rule['values'] ?? [];
            if (! in_array($value, $allowed, true)) {
                $issues[] = ['path' => $path, 'message' => 'Invalid option: expected one of "'.implode('"|"', $allowed).'"'];

                return null;
            }

            return $value;
        }

        if ($type === 'boolean') {
            if (! is_bool($value)) {
                $issues[] = ['path' => $path, 'message' => 'Invalid input: expected boolean, received '.self::typeOf($value)];

                return null;
            }

            return $value;
        }

        if ($type === 'number' || $type === 'coerce_number') {
            if ($type === 'coerce_number') {
                if (is_bool($value)) {
                    $value = $value ? 1 : 0;
                } elseif (is_string($value)) {
                    $trimmed = trim($value);
                    if ($trimmed === '') {
                        $value = 0;
                    } elseif (is_numeric($trimmed)) {
                        $float = (float) $trimmed;
                        $value = floor($float) === $float ? (int) $float : $float;
                    } else {
                        $issues[] = ['path' => $path, 'message' => 'Invalid input: expected number, received NaN'];

                        return null;
                    }
                }
            }
            if ((! is_int($value) && ! is_float($value)) || ! is_finite((float) $value)) {
                $issues[] = ['path' => $path, 'message' => 'Invalid input: expected number, received '.self::typeOf($value)];

                return null;
            }
            if (isset($rule['min']) && $value < $rule['min']) {
                $issues[] = ['path' => $path, 'message' => "Too small: expected number to be >={$rule['min']}"];

                return null;
            }
            if (isset($rule['max']) && $value > $rule['max']) {
                $issues[] = ['path' => $path, 'message' => "Too big: expected number to be <={$rule['max']}"];

                return null;
            }

            return $value;
        }

        if ($type === 'string' || $type === 'uuid' || $type === 'datetime' || $type === 'email') {
            if (! is_string($value)) {
                $issues[] = ['path' => $path, 'message' => 'Invalid input: expected string, received '.self::typeOf($value)];

                return null;
            }
            if ($type === 'uuid' && ! Validation::isUuid($value)) {
                $issues[] = ['path' => $path, 'message' => 'Invalid UUID'];

                return null;
            }
            if ($type === 'datetime' && ! self::isIsoDatetime($value)) {
                $issues[] = ['path' => $path, 'message' => 'Invalid ISO datetime'];

                return null;
            }
            if ($type === 'email' && ! Validation::isEmail($value)) {
                $issues[] = ['path' => $path, 'message' => 'Invalid email address'];

                return null;
            }
            $len = intdiv(strlen(mb_convert_encoding($value, 'UTF-16LE', 'UTF-8')), 2);
            if (isset($rule['min']) && $len < $rule['min']) {
                $issues[] = ['path' => $path, 'message' => "Too small: expected string to have >={$rule['min']} characters"];

                return null;
            }
            if (isset($rule['max']) && $len > $rule['max']) {
                $issues[] = ['path' => $path, 'message' => "Too big: expected string to have <={$rule['max']} characters"];

                return null;
            }

            return $value;
        }

        return $value;
    }

    /** @param FieldSpec $rule */
    private static function expectedTypeName(array $rule): string
    {
        return match ($rule['type'] ?? 'any') {
            'string', 'uuid', 'datetime', 'email' => 'string',
            'number', 'coerce_number' => 'number',
            'boolean' => 'boolean',
            'schema' => 'object',
            'enum' => 'string',
            default => 'value',
        };
    }

    private static function typeOf(mixed $value): string
    {
        return match (true) {
            $value === null => 'null',
            is_bool($value) => 'boolean',
            is_int($value) || is_float($value) => 'number',
            is_string($value) => 'string',
            is_array($value) && array_is_list($value) => 'array',
            default => 'object',
        };
    }

    private static function isIsoDatetime(string $value): bool
    {
        if (preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/D', $value) !== 1) {
            return false;
        }
        $year = (int) substr($value, 0, 4);
        $month = (int) substr($value, 5, 2);
        $day = (int) substr($value, 8, 2);
        $hour = (int) substr($value, 11, 2);
        $min = (int) substr($value, 14, 2);
        $sec = (int) substr($value, 17, 2);
        if (! checkdate($month, $day, $year) || $hour > 23 || $min > 59 || $sec > 59) {
            return false;
        }
        try {
            new DateTimeImmutable($value);

            return true;
        } catch (Throwable) {
            return false;
        }
    }
}
