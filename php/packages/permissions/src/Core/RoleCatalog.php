<?php

declare(strict_types=1);

namespace Molecule\Core;

abstract class RoleCatalog
{
    private int $counter = 0;

    /** @var array<string,array<string,mixed>> */
    protected array $roles = [];

    /** @param array<string,mixed> $permission
     * @return array<string,mixed> */
    protected function permission(array $permission): array
    {
        if (! isset($permission['id']) || $permission['id'] === '') {
            $permission['id'] = 'perm-'.(int) (microtime(true) * 1000).'-'.bin2hex(random_bytes(3));
        }

        return $permission;
    }

    protected function find(string $name): ?string
    {
        foreach ($this->roles as $id => $role) {
            if ($role['name'] === $name) {
                return $id;
            }
        }

        return null;
    }

    /** @return array<string,mixed> */
    protected function describe(string $name): array
    {
        return $this->roles[$this->find($name)] ?? ['id' => $name, 'name' => $name, 'permissions' => []];
    }

    /** @param array<string,mixed> $role
     * @return array<string,mixed> */
    public function createRole(array $role): array
    {
        $permissions = array_map($this->permission(...), $role['permissions']);
        $id = 'role-'.(++$this->counter);
        $row = ['id' => $id, 'name' => $role['name']];
        if (isset($role['description'])) {
            $row['description'] = $role['description'];
        }
        $row['permissions'] = $permissions;

        return $this->roles[$id] = $row;
    }

    /** @return list<array<string,mixed>> */
    public function getPermissions(string $role): array
    {
        return $this->describe($role)['permissions'];
    }

    /** @param array<string,mixed> $permission */
    public function addPermission(string $role, array $permission): void
    {
        $id = $this->find($role);
        if ($id !== null) {
            $this->roles[$id]['permissions'][] = $this->permission($permission);
        }
    }

    public function removePermission(string $role, string $permissionId): void
    {
        $id = $this->find($role);
        if ($id !== null) {
            $this->roles[$id]['permissions'] = array_values(array_filter($this->roles[$id]['permissions'], static fn ($p) => $p['id'] !== $permissionId));
        }
    }
}
