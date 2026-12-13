<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\RoleCatalog;

final class CustomPermissions extends RoleCatalog
{
    /** @var array<string,list<array{role:string,scope:?string}>> */
    private array $assignments = [];

    public function __construct(private readonly bool $wildcards = true) {}

    public function assign(string $subject, string $role, ?string $scope = null): void
    {
        $entry = compact('role', 'scope');
        if (! in_array($entry, $this->assignments[$subject] ?? [], true)) {
            $this->assignments[$subject][] = $entry;
        }
    }

    public function revoke(string $subject, string $role, ?string $scope = null): void
    {
        $entry = compact('role', 'scope');
        $this->assignments[$subject] = array_values(array_filter($this->assignments[$subject] ?? [], static fn ($v) => $v !== $entry));
    }

    public function deleteRole(string $roleId): void
    {
        if (! isset($this->roles[$roleId])) {
            return;
        }
        $name = $this->roles[$roleId]['name'];
        foreach ($this->assignments as $subject => $entries) {
            $this->assignments[$subject] = array_values(array_filter($entries, static fn ($v) => $v['role'] !== $name));
        }
        unset($this->roles[$roleId]);
    }

    /** @return list<array<string,mixed>> */
    public function getRoles(string $subject): array
    {
        $roles = [];
        foreach ($this->assignments[$subject] ?? [] as $entry) {
            $row = $this->describe($entry['role']);
            if ($entry['scope'] !== null) {
                $row['scope'] = $entry['scope'];
            }
            $roles[] = $row;
        }

        return $roles;
    }

    private function matches(string $value, string $pattern): bool
    {
        return $value === $pattern || ($this->wildcards && $pattern === '*');
    }

    /** @param array<string,mixed>|null $context */
    public function can(string $subject, string $action, string $resource, ?array $context = null): bool
    {
        foreach ($this->getRoles($subject) as $role) {
            if (isset($role['scope']) && ($context['scope'] ?? null) !== $role['scope']) {
                continue;
            }
            foreach ($role['permissions'] as $p) {
                if (! $this->matches($action, $p['action']) || ! $this->matches($resource, $p['resource'])) {
                    continue;
                }
                foreach ($p['conditions'] ?? [] as $key => $value) {
                    if (! array_key_exists($key, $context ?? []) || is_array($value) || $context[$key] !== $value) {
                        continue 2;
                    }
                }

                return true;
            }
        }

        return false;
    }
}
