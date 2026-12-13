<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class MultiTenancy extends Service
{
    protected function category(): string
    {
        return 'multi-tenancy';
    }

    protected function missing(): string
    {
        return "Multi-tenancy provider not configured. Bond one first using bond('multi-tenancy', provider).";
    }

    public function setTenant(mixed $tenantId): mixed
    {
        $this->forward('setTenant', $tenantId);

        return null;
    }

    public function getTenant(): mixed
    {
        return $this->forward('getTenant');
    }

    public function createTenant(mixed $tenant): mixed
    {
        return $this->forward('createTenant', $tenant);
    }

    public function deleteTenant(mixed $tenantId): mixed
    {
        return $this->forward('deleteTenant', $tenantId);
    }

    public function listTenants(): mixed
    {
        return $this->forward('listTenants');
    }

    public function getTenantMiddleware(): mixed
    {
        return $this->forward('getTenantMiddleware');
    }
}
