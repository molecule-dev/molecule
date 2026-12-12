<?php

declare(strict_types=1);

namespace Molecule\Middleware;

use Closure;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

final class Validation
{
    /** @param list<mixed> $data
     * @return array<string,mixed> */
    public static function paginated(array $data, int $total, int $page, int $perPage): array
    {
        $totalPages = (int) ceil($total / $perPage);
        $hasMore = $page * $perPage < $total;

        return ['data' => $data, 'pagination' => compact('page', 'perPage', 'total', 'totalPages', 'hasMore')];
    }

    /** @return array{data:mixed} */
    public static function success(mixed $data): array
    {
        return compact('data');
    }

    /** @param list<array<string,string>>|null $errors
     * @return array<string,mixed> */
    public static function error(string $message, ?array $errors = null): array
    {
        return ['error' => $message] + ($errors === null ? [] : compact('errors'));
    }

    /** @param array<string,mixed> $input
     * @return array<string,mixed> */
    public static function idParamSchema(array $input): array
    {
        $id = $input['id'] ?? null;
        if (! is_string($id)) {
            throw new InvalidFields([self::stringIssue('id', $input)]);
        }
        if (! preg_match('/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/iD', $id)) {
            throw new InvalidFields([['field' => 'id', 'message' => 'Invalid UUID', 'code' => 'invalid_format']]);
        }

        return compact('id');
    }

    /** @param array<string,mixed> $input
     * @return array{field:string,message:string,code:string} */
    private static function stringIssue(string $field, array $input): array
    {
        $v = $input[$field] ?? null;
        $type = match (true) {
            ! array_key_exists($field, $input) => 'undefined',is_bool($v) => 'boolean',is_float($v) || is_int($v) => 'number',is_array($v) && array_is_list($v) => 'array',$v === null => 'null',default => 'object'
        };

        return ['field' => $field, 'message' => "Invalid input: expected string, received $type", 'code' => 'invalid_type'];
    }

    /** @param array<string,mixed> $input
     * @return array<string,mixed> */
    public static function paginationSchema(array $input): array
    {
        return self::pagination($input, false);
    }

    /** @param array<string,mixed> $input
     * @return array<string,mixed> */
    public static function searchQuerySchema(array $input): array
    {
        return self::pagination($input, true);
    }

    /** @param array<string,mixed> $input
     * @return array<string,mixed> */
    private static function pagination(array $input, bool $search): array
    {
        $errors = [];
        $output = [];
        foreach (['page' => 1, 'perPage' => 20] as $field => $default) {
            $value = array_key_exists($field, $input) ? $input[$field] : $default;
            if ($value === null || is_bool($value) || (is_string($value) && trim($value) === '')) {
                $value = (int) $value;
            }
            if (! is_numeric($value)) {
                $errors[] = compact('field') + ['message' => 'Invalid input: expected number, received NaN', 'code' => 'invalid_type'];
            } elseif ((float) $value !== floor((float) $value)) {
                $errors[] = compact('field') + ['message' => 'Invalid input: expected int, received number', 'code' => 'invalid_type'];
            } elseif ($value <= 0) {
                $errors[] = compact('field') + ['message' => 'Too small: expected number to be >0', 'code' => 'too_small'];
            } elseif ($field === 'perPage' && $value > 100) {
                $errors[] = compact('field') + ['message' => 'Too big: expected number to be <=100', 'code' => 'too_big'];
            } else {
                $output[$field] = (int) $value;
            }
        }
        foreach ($search ? ['sort', 'order', 'q'] : ['sort', 'order'] as $field) {
            if ($field === 'order') {
                $order = array_key_exists($field, $input) ? $input[$field] : 'desc';
                if (! in_array($order, ['asc', 'desc'], true)) {
                    $errors[] = compact('field') + ['message' => 'Invalid option: expected one of "asc"|"desc"', 'code' => 'invalid_value'];
                } else {
                    $output[$field] = $order;
                }
            } elseif (array_key_exists($field, $input)) {
                if (! is_string($input[$field])) {
                    $errors[] = self::stringIssue($field, $input);
                } else {
                    $output[$field] = $input[$field];
                }
            }
        }
        if ($errors) {
            throw new InvalidFields($errors);
        }

        return $output;
    }

    /** @param array<string,callable> $schema
     * @param array{body?:callable,status?:int} $options */
    public static function validate(array $schema, array $options = []): Closure
    {
        return static function (Request $request, Closure $next) use ($schema, $options): Response {
            try {
                if (isset($schema['body'])) {
                    $request->replace($schema['body']($request->isJson() ? $request->json()->all() : $request->request->all()));
                }
                if (isset($schema['params'])) {
                    $route = $request->route();
                    $params = $schema['params']($route?->parameters() ?? $request->attributes->all());
                    if ($route) {
                        foreach (array_keys($route->parameters()) as $key) {
                            $route->forgetParameter($key);
                        }
                        foreach ($params as $key => $value) {
                            $route->setParameter($key, $value);
                        }
                    } else {
                        $request->attributes->replace($params);
                    }
                }
                if (isset($schema['query'])) {
                    $request->query->replace($schema['query']($request->query->all()));
                }
            } catch (InvalidFields $error) {
                $body = isset($options['body']) ? $options['body']($error->errors) : self::error($error->getMessage(), $error->errors);

                return new JsonResponse($body, $options['status'] ?? 400);
            }

            return $next($request);
        };
    }

    /** @param array{body?:callable,status?:int} $options */
    public static function validateBody(callable $schema, array $options = []): Closure
    {
        return self::validate(['body' => $schema], $options);
    }

    /** @param array{body?:callable,status?:int} $options */
    public static function validateParams(callable $schema, array $options = []): Closure
    {
        return self::validate(['params' => $schema], $options);
    }

    /** @param array{body?:callable,status?:int} $options */
    public static function validateQuery(callable $schema, array $options = []): Closure
    {
        return self::validate(['query' => $schema], $options);
    }
}
