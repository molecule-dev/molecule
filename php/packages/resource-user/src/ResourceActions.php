<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Database\Query\Builder;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Str;

trait ResourceActions
{
    /** @param array<string,mixed> $identity
     * @param array<string,mixed> $extra */
    private function add(Builder $query, array $identity, array $extra = []): JsonResponse
    {
        $query->where($identity);
        if (! $query->exists()) {
            $query->insertOrIgnore(['id' => (string) Str::uuid()] + $identity + $extra);
        }

        return response()->json($query->firstOrFail(), 201);
    }

    private function page(Request $request, Builder $query): JsonResponse
    {
        $integer = static fn ($s) => is_string($s) && preg_match('/^\s*([+-]?\d+)/', $s, $m) ? (int) $m[1] : 0;
        $limit = min(500, max(1, $integer($request->query('limit')) ?: 20));
        $offset = $integer($request->query('offset'));
        $total = $query->count();
        $data = $query->orderByDesc('createdAt')->limit($limit)->offset(max(0, $offset))->get();

        return response()->json(compact('data', 'total', 'limit', 'offset'));
    }

    /** @param array<string,mixed> $input
     * @param array<string,int> $rules */
    private function invalidFields(string $name, array $input, array $rules): ?JsonResponse
    {
        $errors = [];
        foreach ($rules as $field => $max) {
            if (! array_key_exists($field, $input) && $field === 'folder') {
                continue;
            }
            $value = $input[$field] ?? null;
            if (! is_string($value)) {
                $type = ! array_key_exists($field, $input) ? 'undefined' : match (gettype($value)) {
                    'integer','double' => 'number','NULL' => 'null','array' => array_is_list($value) ? 'array' : 'object',default => gettype($value)
                };
                $errors[] = "$field: Invalid input: expected string, received $type";
            } elseif ($value === '') {
                $errors[] = "$field: Too small: expected string to have >=1 characters";
            } elseif (mb_strlen($value) > $max) {
                $errors[] = "$field: Too big: expected string to have <=$max characters";
            }
        }

        return $errors ? response()->json(['error' => implode(', ', $errors), 'errorKey' => $name.'.error.validationFailed'], 400) : null;
    }

    private function failure(string $name, string $operation, string $message): JsonResponse
    {
        return response()->json(['error' => 'Failed to '.$message, 'errorKey' => $name.'.error.'.$operation.'Failed'], 500);
    }
}
