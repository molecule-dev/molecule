<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use RuntimeException;
use Throwable;

final class SchemaMultiTenancy
{
    private const DEFAULT_TENANT_HEADER = 'x-tenant-id';

    /** @var list<array{tenantId:?string}> */
    private static array $contextStack = [];

    private string $tenantHeader;

    private ?string $defaultTenantId;

    /** @var (callable(mixed):mixed)|null */
    private mixed $resolveAuthorizedTenantIds;

    private bool $allowUnauthorizedTenantHeader;

    /** @var array<string,array<string,mixed>> */
    private array $tenantStore = [];

    /**
     * @param  array{
     *     tenantHeader?:string,
     *     defaultTenantId?:string|null,
     *     resolveAuthorizedTenantIds?:(callable(mixed):mixed)|null,
     *     allowUnauthorizedTenantHeader?:bool
     * }  $config
     */
    public function __construct(array $config = [])
    {
        $this->tenantHeader = $config['tenantHeader'] ?? self::DEFAULT_TENANT_HEADER;
        $this->defaultTenantId = $config['defaultTenantId'] ?? null;
        $this->resolveAuthorizedTenantIds = $config['resolveAuthorizedTenantIds'] ?? null;
        $this->allowUnauthorizedTenantHeader = ($config['allowUnauthorizedTenantHeader'] ?? false) === true;
    }

    /**
     * @template T
     *
     * @param  callable():T  $fn
     * @return T
     */
    public static function runWithTenant(string $tenantId, callable $fn): mixed
    {
        self::$contextStack[] = ['tenantId' => $tenantId];
        try {
            return $fn();
        } finally {
            array_pop(self::$contextStack);
        }
    }

    public function setTenant(string $tenantId): void
    {
        $count = count(self::$contextStack);
        if ($count === 0) {
            throw new RuntimeException(
                'setTenant() called outside of a tenant request scope. Tenant context '
                .'is request-scoped (AsyncLocalStorage) to prevent cross-request tenant '
                .'bleed '.mb_chr(0x2014, 'UTF-8').' call it inside getTenantMiddleware() or runWithTenant().'
            );
        }
        self::$contextStack[$count - 1]['tenantId'] = $tenantId;
    }

    public function getTenant(): ?string
    {
        $count = count(self::$contextStack);
        if ($count === 0) {
            return null;
        }

        return self::$contextStack[$count - 1]['tenantId'];
    }

    /**
     * @param  array{name:string,metadata?:array<string,mixed>}  $tenant
     * @return array<string,mixed>
     */
    public function createTenant(array $tenant): array
    {
        $now = gmdate('Y-m-d\TH:i:s.000\Z');
        $id = base_convert((string) (int) floor(microtime(true) * 1000), 10, 36).'-'.bin2hex(random_bytes(4));
        $newTenant = [
            'id' => $id,
            'name' => $tenant['name'],
            'status' => 'active',
            'createdAt' => $now,
            'updatedAt' => $now,
        ];
        if (array_key_exists('metadata', $tenant)) {
            $newTenant['metadata'] = $tenant['metadata'];
        }
        $this->tenantStore[$id] = $newTenant;

        return $newTenant;
    }

    public function deleteTenant(string $tenantId): void
    {
        if (! isset($this->tenantStore[$tenantId])) {
            throw new RuntimeException("Tenant not found: {$tenantId}");
        }
        unset($this->tenantStore[$tenantId]);
        $count = count(self::$contextStack);
        if ($count > 0 && self::$contextStack[$count - 1]['tenantId'] === $tenantId) {
            self::$contextStack[$count - 1]['tenantId'] = null;
        }
    }

    /** @return list<array<string,mixed>> */
    public function listTenants(): array
    {
        return array_values($this->tenantStore);
    }

    /**
     * @return Closure(array<string,mixed>, object, callable):void
     */
    public function getTenantMiddleware(): Closure
    {
        return function (array $req, object $res, callable $next): void {
            $headers = is_array($req['headers'] ?? null) ? $req['headers'] : [];
            $lowerKey = strtolower($this->tenantHeader);
            $headerVal = null;
            foreach ($headers as $k => $v) {
                if (strtolower((string) $k) === $lowerKey) {
                    $headerVal = is_array($v) ? ($v[0] ?? null) : $v;
                    break;
                }
            }
            $headerTenantId = is_string($headerVal) && $headerVal !== '' ? $headerVal : null;

            if ($headerTenantId === null) {
                if ($this->defaultTenantId !== null && $this->defaultTenantId !== '') {
                    self::runWithTenant($this->defaultTenantId, static function () use ($next): void {
                        $next();
                    });

                    return;
                }
                self::respondJson($res, 400, ['error' => "Missing required header: {$this->tenantHeader}"]);

                return;
            }

            if ($this->resolveAuthorizedTenantIds === null && ! $this->allowUnauthorizedTenantHeader) {
                self::respondJson($res, 403, [
                    'error' => "Tenant header '{$this->tenantHeader}' cannot be honored: no tenant authorization is configured.",
                ]);

                return;
            }

            if (is_callable($this->resolveAuthorizedTenantIds)) {
                try {
                    $authorized = self::toTenantIdList(($this->resolveAuthorizedTenantIds)($req));
                } catch (Throwable $error) {
                    $next($error);

                    return;
                }
                if (! in_array($headerTenantId, $authorized, true)) {
                    self::respondJson($res, 403, ['error' => "Not authorized for tenant: {$headerTenantId}"]);

                    return;
                }
            }

            $tenant = $this->tenantStore[$headerTenantId] ?? null;
            if ($tenant === null) {
                self::respondJson($res, 404, ['error' => "Tenant not found: {$headerTenantId}"]);

                return;
            }
            if (($tenant['status'] ?? null) !== 'active') {
                self::respondJson($res, 403, ['error' => "Tenant is not active: {$headerTenantId}"]);

                return;
            }

            self::runWithTenant($headerTenantId, static function () use ($next): void {
                $next();
            });
        };
    }

    /** @return list<string> */
    private static function toTenantIdList(mixed $result): array
    {
        if ($result === null) {
            return [];
        }
        if (is_array($result)) {
            $out = [];
            foreach ($result as $item) {
                if (is_string($item)) {
                    $out[] = $item;
                }
            }

            return $out;
        }

        return is_string($result) ? [$result] : [];
    }

    /** @param array<string,mixed> $body */
    private static function respondJson(object $res, int $status, array $body): void
    {
        /** @var callable(int):object $statusFn */
        $statusFn = [$res, 'status'];
        $chained = $statusFn($status);
        /** @var callable(array<string,mixed>):void $jsonFn */
        $jsonFn = [$chained, 'json'];
        $jsonFn($body);
    }
}
