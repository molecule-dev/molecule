<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Permissions extends Service
{
    protected function category(): string
    {
        return 'permissions';
    }

    protected function missing(): string
    {
        return "Permissions provider not configured. Bond one first using bond('permissions', provider).";
    }

    public function can(mixed $subject, mixed $action, mixed $resource, mixed $context = null): mixed
    {
        return $this->forward('can', $subject, $action, $resource, $context);
    }

    public function assign(mixed $subject, mixed $role, mixed $scope = null): mixed
    {
        return $this->forward('assign', $subject, $role, $scope);
    }

    public function revoke(mixed $subject, mixed $role, mixed $scope = null): mixed
    {
        return $this->forward('revoke', $subject, $role, $scope);
    }

    public function getRoles(mixed $subject): mixed
    {
        return $this->forward('getRoles', $subject);
    }

    public function createRole(mixed $role): mixed
    {
        return $this->forward('createRole', $role);
    }

    public function deleteRole(mixed $roleId): mixed
    {
        return $this->forward('deleteRole', $roleId);
    }

    public function getPermissions(mixed $role): mixed
    {
        return $this->forward('getPermissions', $role);
    }

    public function addPermission(mixed $role, mixed $permission): mixed
    {
        return $this->forward('addPermission', $role, $permission);
    }

    public function removePermission(mixed $role, mixed $permissionId): mixed
    {
        return $this->forward('removePermission', $role, $permissionId);
    }
}
