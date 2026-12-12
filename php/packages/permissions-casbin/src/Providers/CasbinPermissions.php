<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Casbin\Enforcer;
use Casbin\Model\Model;
use InvalidArgumentException;
use Molecule\Core\RoleCatalog;

final class CasbinPermissions extends RoleCatalog
{
    private const MODEL = <<<'MODEL'
[request_definition]
r = sub, act, obj
[policy_definition]
p = sub, act, obj
[role_definition]
g = _, _
[policy_effect]
e = some(where (p.eft == allow))
[matchers]
m = g(r.sub, p.sub) && r.obj == p.obj && r.act == p.act
MODEL;

    private Enforcer $engine;

    /** @param array<string,mixed> $options */
    public function __construct(array $options = [])
    {
        $model = $options['modelText'] ?? null;
        $definition = $model === null && isset($options['modelPath']) ? $options['modelPath'] : Model::newModelFromString($model ?? self::MODEL);
        $this->engine = new Enforcer($definition, $options['adapter'] ?? $options['policyPath'] ?? null);
        if (isset($options['policyPath']) && ! isset($options['adapter'])) {
            $this->engine->enableAutoSave(false);
        }
    }

    private function rejectScope(?string $scope): void
    {
        if ($scope !== null) {
            throw new InvalidArgumentException('Casbin cannot enforce assignment scopes with this model. Use the custom permissions provider.');
        }
    }

    /** @param array<string,mixed> $p */
    private function check(array $p): void
    {
        if (! empty($p['conditions'])) {
            throw new InvalidArgumentException("The casbin permissions bond is RBAC-only and does not enforce ABAC conditions on '{$p['action']}'/'{$p['resource']}'; registering it would grant the permission unconditionally. Use @molecule/api-permissions-custom for conditional permissions.");
        }
    }

    public function assign(string $subject, string $role, ?string $scope = null): void
    {
        $this->rejectScope($scope);
        $this->engine->addGroupingPolicy($subject, $role);
    }

    public function revoke(string $subject, string $role, ?string $scope = null): void
    {
        $this->rejectScope($scope);
        $this->engine->removeGroupingPolicy($subject, $role);
    }

    /** @param array<string,mixed>|null $context */
    public function can(string $subject, string $action, string $resource, ?array $context = null): bool
    {
        return $this->engine->enforce($subject, $action, $resource);
    }

    /** @return list<array<string,mixed>> */
    public function getRoles(string $subject): array
    {
        return array_values(array_map($this->describe(...), $this->engine->getRolesForUser($subject) ?? []));
    }

    public function createRole(array $role): array
    {
        $rules = [];
        foreach ($role['permissions'] as $permission) {
            $this->check($permission);
            $rule = [$role['name'], $permission['action'], $permission['resource']];
            if (! in_array($rule, $rules, true) && ! $this->engine->hasPolicy(...$rule)) {
                $rules[] = $rule;
            }
        }
        if (count($rules) > 1) {
            $this->engine->addPolicies($rules);
        } elseif ($rules) {
            $this->engine->addPolicy(...$rules[0]);
        }

        return parent::createRole($role);
    }

    public function deleteRole(string $roleId): void
    {
        if (! isset($this->roles[$roleId])) {
            return;
        }
        $name = $this->roles[$roleId]['name'];
        $this->engine->removeFilteredPolicy(0, $name);
        $this->engine->removeFilteredGroupingPolicy(1, $name);
        unset($this->roles[$roleId]);
    }

    public function addPermission(string $role, array $permission): void
    {
        $this->check($permission);
        $this->engine->addPolicy($role, $permission['action'], $permission['resource']);
        parent::addPermission($role, $permission);
    }

    public function removePermission(string $role, string $permissionId): void
    {
        foreach (parent::getPermissions($role) as $p) {
            if ($p['id'] === $permissionId) {
                $this->engine->removePolicy($role, $p['action'], $p['resource']);
                break;
            }
        }
        parent::removePermission($role, $permissionId);
    }

    public function getPermissions(string $role): array
    {
        if ($this->find($role) !== null) {
            return parent::getPermissions($role);
        }
        $permissions = [];
        foreach ($this->engine->getFilteredPolicy(0, $role) as $index => $row) {
            $permissions[] = ['id' => "policy-$index", 'action' => $row[1], 'resource' => $row[2]];
        }

        return $permissions;
    }
}
