<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;

final readonly class DatabaseFlags
{
    public function __construct(private string $tableName = 'feature_flags') {}

    /** @return array<string,mixed> */
    private function present(\stdClass $row): array
    {
        $flag = ['name' => $row->name, 'enabled' => (bool) $row->enabled, 'createdAt' => $row->created_at, 'updatedAt' => $row->updated_at];
        if ($row->description !== null) {
            $flag['description'] = $row->description;
        }
        if ($row->rules !== null) {
            $flag['rules'] = json_decode($row->rules, true, flags: JSON_THROW_ON_ERROR);
        }
        if ($row->percentage !== null) {
            $flag['percentage'] = $row->percentage;
        }

        return $flag;
    }

    /** @return array<string,mixed>|null */
    public function getFlag(string $name): ?array
    {
        $row = DB::table($this->tableName)->where('name', $name)->first();

        return $row ? $this->present($row) : null;
    }

    /** @param array<string,mixed> $flag
     * @return array<string,mixed> */
    public function setFlag(array $flag): array
    {
        $now = (new \DateTimeImmutable('now', new \DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
        $fields = ['enabled' => $flag['enabled'], 'description' => $flag['description'] ?? null, 'rules' => isset($flag['rules']) ? json_encode($flag['rules'], JSON_THROW_ON_ERROR) : null, 'percentage' => $flag['percentage'] ?? null, 'updated_at' => $now];
        DB::table($this->tableName)->upsert([['id' => (string) Str::uuid(), 'name' => $flag['name'], 'created_at' => $now] + $fields], ['name'], array_keys($fields));
        $created = DB::table($this->tableName)->where('name', $flag['name'])->value('created_at');
        $out = [];
        foreach (['name', 'enabled', 'description', 'rules', 'percentage'] as $key) {
            if (array_key_exists($key, $flag)) {
                $out[$key] = $flag[$key];
            }
        }

        return $out + ['createdAt' => $created, 'updatedAt' => $now];
    }

    public function deleteFlag(string $name): void
    {
        if (! DB::table($this->tableName)->where('name', $name)->delete()) {
            throw new \RuntimeException("Feature flag not found: $name");
        }
    }

    /** @return list<array<string,mixed>> */
    public function getAllFlags(): array
    {
        $all = [];
        foreach (DB::table($this->tableName)->orderBy('name')->get() as $row) {
            $all[] = $this->present($row);
        }

        return $all;
    }

    /** @param array<string,mixed> $rule
     * @param array<string,mixed> $attributes */
    private function matches(array $rule, array $attributes): bool
    {
        $actual = array_key_exists($rule['attribute'], $attributes) ? $attributes[$rule['attribute']] : new \stdClass;
        $value = $rule['value'] ?? null;
        $numeric = (is_int($actual) || is_float($actual)) && (is_int($value) || is_float($value));
        $equal = $numeric ? $actual == $value : (! is_array($actual) && $actual === $value);

        return match ($rule['operator']) {
            'eq' => $equal,'neq' => ! $equal,
            'in' => is_array($value) && in_array($actual, $value, true),
            'notIn' => is_array($value) && ! in_array($actual, $value, true),
            'lt' => $numeric && $actual < $value,'gt' => $numeric && $actual > $value,default => false
        };
    }

    /** @param array<string,mixed>|null $context
     * @param array<string,mixed> $flag */
    private function evaluate(array $flag, ?array $context): bool
    {
        if (! $flag['enabled']) {
            return false;
        }
        if ($context === null) {
            return true;
        }
        foreach ($flag['rules'] ?? [] as $rule) {
            if (! $this->matches($rule, $context['attributes'] ?? [])) {
                return false;
            }
        }
        if (! isset($flag['percentage'],$context['userId']) || $context['userId'] === '') {
            return true;
        }
        $hash = 0;
        $bytes = mb_convert_encoding($context['userId'].':'.$flag['name'], 'UTF-16LE', 'UTF-8');
        foreach (unpack('v*', $bytes) ?: [] as $unit) {
            $hash = ($hash * 31 + $unit) & 0xFFFFFFFF;
        }
        if ($hash >= 0x80000000) {
            $hash -= 0x100000000;
        }

        return abs($hash) % 100 < $flag['percentage'];
    }

    /** @param array<string,mixed>|null $context */
    public function isEnabled(string $name, ?array $context = null): bool
    {
        $flag = $this->getFlag($name);

        return $flag !== null && $this->evaluate($flag, $context);
    }

    /** @param list<string>|null $flags
     * @return array<string,bool> */
    public function evaluateForUser(string $userId, ?array $flags = null): array
    {
        $q = DB::table($this->tableName);
        if ($flags) {
            $q->whereIn('name', $flags);
        }
        $result = [];
        foreach ($q->get() as $row) {
            $result[$row->name] = $this->evaluate($this->present($row), compact('userId'));
        }

        return $result;
    }
}
