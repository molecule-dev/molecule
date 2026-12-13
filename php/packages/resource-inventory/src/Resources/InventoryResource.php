<?php

declare(strict_types=1);

namespace Molecule\Resources;

use DateTimeImmutable;
use DateTimeZone;
use Illuminate\Database\Connection;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\DataStore;
use Molecule\Core\I18n;
use PDO;
use RuntimeException;
use Symfony\Component\HttpFoundation\Response;

/**
 * Stock levels, reservations, low-stock alerts, movement history, and bulk updates (`@molecule/api-resource-inventory`).
 */
final readonly class InventoryResource
{
    public const string STOCK_TABLE = 'inventory_stock';

    public const string RESERVATIONS_TABLE = 'inventory_reservations';

    public const string MOVEMENTS_TABLE = 'inventory_movements';

    public const string INVENTORY_ADMIN_PERMISSION = 'inventory:manage';

    public const int MAX_STOCK = 2_147_483_647;

    private Database $database;

    private I18n $i18n;

    public function __construct(private Bonds $bonds, ?I18n $i18n = null)
    {
        $this->database = new Database($bonds);
        $this->i18n = $i18n ?? new I18n($bonds);
    }

    public static function schemaSql(): string
    {
        return <<<'SQL'
CREATE TABLE IF NOT EXISTS "inventory_stock" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "productId" TEXT NOT NULL,
  "variantId" TEXT,
  "total" INTEGER NOT NULL DEFAULT 0 CHECK ("total" >= 0),
  "reserved" INTEGER NOT NULL DEFAULT 0 CHECK ("reserved" >= 0 AND "reserved" <= "total"),
  "lowStockThreshold" INTEGER NOT NULL DEFAULT 10 CHECK ("lowStockThreshold" >= 0),
  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("productId", "variantId")
);

CREATE TABLE IF NOT EXISTS "inventory_reservations" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "productId" TEXT NOT NULL,
  "variantId" TEXT,
  "quantity" INTEGER NOT NULL CHECK ("quantity" >= 1),
  "orderId" TEXT NOT NULL,
  "userId" TEXT CHECK (length("userId") > 0),
  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "inventory_movements" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "productId" TEXT NOT NULL,
  "variantId" TEXT,
  "type" TEXT NOT NULL CHECK ("type" IN ('adjustment', 'reservation', 'release', 'confirmation')),
  "quantity" INTEGER NOT NULL,
  "reason" TEXT,
  "referenceId" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "idx_inventory_movements_product_created" ON "inventory_movements" ("productId", "createdAt" DESC);
SQL;
    }

    public static function installSchema(PDO|Connection $db): void
    {
        $pdo = $db instanceof Connection ? $db->getPdo() : $db;
        foreach (array_filter(array_map('trim', explode(';', self::schemaSql()))) as $statement) {
            $pdo->exec($statement);
        }
    }

    /** @return list<array{method:string,path:string,handler:string,middlewares:list<string>}> */
    public static function routes(): array
    {
        return [
            ['method' => 'get', 'path' => '/inventory/alerts', 'handler' => 'getAlerts', 'middlewares' => ['authenticate']],
            ['method' => 'get', 'path' => '/inventory/:productId', 'handler' => 'getStock', 'middlewares' => ['authenticate']],
            ['method' => 'put', 'path' => '/inventory/:productId', 'handler' => 'updateStock', 'middlewares' => ['requireInventoryAdmin']],
            ['method' => 'post', 'path' => '/inventory/:productId/reserve', 'handler' => 'reserve', 'middlewares' => ['authenticate']],
            ['method' => 'delete', 'path' => '/inventory/reservations/:reservationId', 'handler' => 'release', 'middlewares' => ['authenticate']],
            ['method' => 'post', 'path' => '/inventory/reservations/:reservationId/confirm', 'handler' => 'confirm', 'middlewares' => ['authenticate']],
            ['method' => 'get', 'path' => '/inventory/:productId/movements', 'handler' => 'getMovements', 'middlewares' => ['authenticate']],
            ['method' => 'post', 'path' => '/inventory/bulk', 'handler' => 'bulkUpdate', 'middlewares' => ['requireInventoryAdmin']],
        ];
    }

    /** @param array<string,mixed>|null $session */
    public static function isInventoryAdmin(?array $session): bool
    {
        if ($session === null || ! isset($session['userId']) || ! is_string($session['userId']) || $session['userId'] === '') {
            return false;
        }
        if (($session['isAdmin'] ?? false) === true) {
            return true;
        }
        if (($session['role'] ?? null) === 'admin') {
            return true;
        }
        if (isset($session['roles']) && is_array($session['roles']) && in_array('admin', $session['roles'], true)) {
            return true;
        }
        if (
            isset($session['permissions'])
            && is_array($session['permissions'])
            && (in_array('admin', $session['permissions'], true) || in_array(self::INVENTORY_ADMIN_PERMISSION, $session['permissions'], true))
        ) {
            return true;
        }

        return false;
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    public static function toStockInfo(array $row): array
    {
        $total = (int) $row['total'];
        $reserved = (int) $row['reserved'];
        $threshold = (int) $row['lowStockThreshold'];
        $available = $total - $reserved;
        $info = [
            'productId' => (string) $row['productId'],
            'available' => $available,
            'reserved' => $reserved,
            'total' => $total,
            'lowStockThreshold' => $threshold,
            'isLowStock' => $available <= $threshold,
        ];
        if (isset($row['variantId']) && $row['variantId'] !== '') {
            $info['variantId'] = (string) $row['variantId'];
        }

        return $info;
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    public static function toReservation(array $row): array
    {
        $res = [
            'id' => (string) $row['id'],
            'productId' => (string) $row['productId'],
            'quantity' => (int) $row['quantity'],
            'orderId' => (string) $row['orderId'],
            'createdAt' => (string) $row['createdAt'],
        ];
        if (isset($row['variantId']) && $row['variantId'] !== '') {
            $res['variantId'] = (string) $row['variantId'];
        }
        if (isset($row['userId']) && $row['userId'] !== '') {
            $res['userId'] = (string) $row['userId'];
        }

        return $res;
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    public static function toStockMovement(array $row): array
    {
        $mov = [
            'id' => (string) $row['id'],
            'productId' => (string) $row['productId'],
            'type' => (string) $row['type'],
            'quantity' => (int) $row['quantity'],
            'createdAt' => (string) $row['createdAt'],
        ];
        if (isset($row['variantId']) && $row['variantId'] !== '') {
            $mov['variantId'] = (string) $row['variantId'];
        }
        if (isset($row['reason']) && $row['reason'] !== '') {
            $mov['reason'] = (string) $row['reason'];
        }
        if (isset($row['referenceId']) && $row['referenceId'] !== '') {
            $mov['referenceId'] = (string) $row['referenceId'];
        }

        return $mov;
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    public static function toLowStockAlert(array $row): array
    {
        $alert = [
            'productId' => (string) $row['productId'],
            'available' => (int) $row['total'] - (int) $row['reserved'],
            'threshold' => (int) $row['lowStockThreshold'],
        ];
        if (isset($row['variantId']) && $row['variantId'] !== '') {
            $alert['variantId'] = (string) $row['variantId'];
        }

        return $alert;
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function dispatch(string $method, string $path, array $body = [], array $query = [], ?array $session = null): array
    {
        $upper = strtoupper($method);
        $trimmed = rtrim($path, '/');

        if ($upper === 'GET' && $trimmed === '/inventory/alerts') {
            return $this->getAlerts($query, $session);
        }
        if ($upper === 'POST' && $trimmed === '/inventory/bulk') {
            return $this->bulkUpdate($body, $session);
        }
        if ($upper === 'POST' && preg_match('#^/inventory/reservations/([^/]+)/confirm$#', $trimmed, $m) === 1) {
            return $this->settle(rawurldecode($m[1]), $session, true);
        }
        if ($upper === 'DELETE' && preg_match('#^/inventory/reservations/([^/]+)$#', $trimmed, $m) === 1) {
            return $this->settle(rawurldecode($m[1]), $session, false);
        }
        if ($upper === 'POST' && preg_match('#^/inventory/([^/]+)/reserve$#', $trimmed, $m) === 1) {
            return $this->reserve(rawurldecode($m[1]), $body, $query, $session);
        }
        if ($upper === 'GET' && preg_match('#^/inventory/([^/]+)/movements$#', $trimmed, $m) === 1) {
            return $this->getMovements(rawurldecode($m[1]), $query, $session);
        }
        if ($upper === 'GET' && preg_match('#^/inventory/([^/]+)$#', $trimmed, $m) === 1) {
            return $this->getStock(rawurldecode($m[1]), $query, $session);
        }
        if ($upper === 'PUT' && preg_match('#^/inventory/([^/]+)$#', $trimmed, $m) === 1) {
            return $this->updateStock(rawurldecode($m[1]), $body, $session);
        }

        return ['status' => 404, 'body' => ['error' => 'Not found.', 'errorKey' => 'resource.error.notFound']];
    }

    public function handle(Request $request): Response
    {
        $body = [];
        $content = $request->getContent();
        if ($content !== '') {
            $decoded = json_decode($content, true);
            if (is_array($decoded)) {
                $body = $decoded;
            }
        }
        $session = $request->attributes->get('session');
        if (! is_array($session)) {
            $userId = $request->attributes->get('userId');
            $session = is_string($userId) && $userId !== '' ? ['userId' => $userId] : null;
        }
        $result = $this->dispatch($request->method(), $request->getPathInfo(), $body, $request->query->all(), $session);
        if ($result['status'] === 204) {
            return new Response('', 204);
        }

        return new JsonResponse($result['body'], $result['status']);
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function getStock(string $productId, array $query, ?array $session): array
    {
        if (! self::sessionUserId($session)) {
            return $this->unauthorized();
        }
        $variantId = isset($query['variantId']) && is_string($query['variantId']) ? $query['variantId'] : null;
        $row = $this->store()->findOne(self::STOCK_TABLE, self::stockWhere($productId, $variantId));
        if ($row === null) {
            return $this->error(404, 'inventory.error.stockNotFound', 'Stock record not found');
        }

        return ['status' => 200, 'body' => self::toStockInfo($row)];
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function updateStock(string $productId, array $body, ?array $session): array
    {
        if (! self::sessionUserId($session)) {
            return $this->unauthorized();
        }
        if (! self::isInventoryAdmin($session)) {
            return $this->error(403, 'inventory.error.forbidden', 'Admin access required to manage inventory');
        }
        if (! self::validAdjustment($body)) {
            return $this->error(400, 'inventory.error.invalidAdjustment', 'Invalid adjustment: quantity and valid type (add, remove, set) are required');
        }
        if ((int) $body['quantity'] < 0) {
            return $this->error(400, 'inventory.error.negativeQuantity', 'Quantity must be non-negative');
        }
        try {
            return ['status' => 200, 'body' => $this->adjustStock($productId, $body)];
        } catch (RuntimeException $e) {
            if (in_array($e->getCode(), [400, 409], true)) {
                [$key, $msg] = explode('|', $e->getMessage(), 2);

                return $this->error((int) $e->getCode(), $key, $msg);
            }
            $this->bonds->getLogger()->error('Failed to update stock', ['productId' => $productId, 'error' => $e]);

            return $this->error(500, 'inventory.error.updateFailed', 'Failed to update stock');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function reserve(string $productId, array $body, array $query, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->unauthorized();
        }
        $variantId = isset($query['variantId']) && is_string($query['variantId']) ? $query['variantId'] : null;
        $quantity = $body['quantity'] ?? null;
        $orderId = $body['orderId'] ?? null;

        if (! is_int($quantity) || $quantity < 1 || $quantity > self::MAX_STOCK) {
            return $this->error(400, 'inventory.error.invalidQuantity', 'Quantity must be at least 1');
        }
        if (! is_string($orderId) || $orderId === '') {
            return $this->error(400, 'inventory.error.orderIdRequired', 'Order ID is required');
        }

        return $this->writeInventory(function () use ($productId, $variantId, $quantity, $orderId, $userId): array {
            $row = $this->store()->findOne(self::STOCK_TABLE, self::stockWhere($productId, $variantId));
            if ($row === null) {
                return $this->error(404, 'inventory.error.stockNotFound', 'Stock record not found');
            }
            if ($quantity > ((int) $row['total'] - (int) $row['reserved'])) {
                return $this->error(409, 'inventory.error.insufficientAvailable', 'Insufficient stock available');
            }
            $now = self::isoNow();
            $reservation = $this->store()->create(self::RESERVATIONS_TABLE, [
                'productId' => $productId,
                'variantId' => $variantId,
                'quantity' => $quantity,
                'orderId' => $orderId,
                'userId' => $userId,
                'createdAt' => $now,
            ]);
            $this->store()->updateById(self::STOCK_TABLE, (string) $row['id'], [
                'reserved' => (int) $row['reserved'] + $quantity,
                'updatedAt' => $now,
            ]);
            $this->store()->create(self::MOVEMENTS_TABLE, [
                'productId' => $productId,
                'variantId' => $variantId,
                'type' => 'reservation',
                'quantity' => -$quantity,
                'reason' => null,
                'referenceId' => $orderId,
                'createdAt' => $now,
            ]);

            return ['status' => 201, 'body' => self::toReservation($reservation['data'] ?? [])];
        });
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function settle(string $reservationId, ?array $session, bool $confirm): array
    {
        $actor = self::sessionUserId($session);
        if ($actor === null) {
            return $this->unauthorized();
        }
        $isAdmin = self::isInventoryAdmin($session);

        return $this->writeInventory(function () use ($reservationId, $actor, $isAdmin, $confirm): array {
            $reservation = $this->store()->findById(self::RESERVATIONS_TABLE, $reservationId);
            if ($reservation === null) {
                return $this->error(404, 'inventory.error.reservationNotFound', 'Reservation not found');
            }
            $owner = isset($reservation['userId']) && is_string($reservation['userId']) ? $reservation['userId'] : null;
            if ($owner !== $actor && ! $isAdmin) {
                return $this->error(403, 'inventory.error.reservationForbidden', 'You do not have permission to modify this reservation');
            }
            $productId = (string) $reservation['productId'];
            $variantId = isset($reservation['variantId']) && is_string($reservation['variantId']) ? $reservation['variantId'] : null;
            $qty = (int) $reservation['quantity'];
            $now = self::isoNow();

            $stock = $this->store()->findOne(self::STOCK_TABLE, self::stockWhere($productId, $variantId));
            if ($stock !== null) {
                $reserved = max(0, (int) $stock['reserved'] - $qty);
                $patch = ['reserved' => $reserved, 'updatedAt' => $now];
                if ($confirm) {
                    $patch['total'] = max($reserved, (int) $stock['total'] - $qty);
                }
                $this->store()->updateById(self::STOCK_TABLE, (string) $stock['id'], $patch);
            }
            $this->store()->create(self::MOVEMENTS_TABLE, [
                'productId' => $productId,
                'variantId' => $variantId,
                'type' => $confirm ? 'confirmation' : 'release',
                'quantity' => $confirm ? -$qty : $qty,
                'reason' => null,
                'referenceId' => $reservationId,
                'createdAt' => $now,
            ]);
            $this->store()->deleteById(self::RESERVATIONS_TABLE, $reservationId);

            return ['status' => 204, 'body' => null];
        });
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function getAlerts(array $query, ?array $session): array
    {
        if (! self::sessionUserId($session)) {
            return $this->unauthorized();
        }
        $custom = isset($query['threshold']) && $query['threshold'] !== '' && is_numeric($query['threshold'])
            ? (float) $query['threshold']
            : null;
        $rows = $this->store()->findMany(self::STOCK_TABLE);
        $alerts = [];
        foreach ($rows as $row) {
            $available = (int) $row['total'] - (int) $row['reserved'];
            $threshold = $custom ?? (int) $row['lowStockThreshold'];
            if ($available <= $threshold) {
                $alerts[] = self::toLowStockAlert($row);
            }
        }

        return ['status' => 200, 'body' => $alerts];
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function getMovements(string $productId, array $query, ?array $session): array
    {
        if (! self::sessionUserId($session)) {
            return $this->unauthorized();
        }
        $page = max(1, (int) ($query['page'] ?? 0) ?: 1);
        $limit = min(100, max(1, (int) ($query['limit'] ?? 0) ?: 20));
        $offset = ($page - 1) * $limit;
        $where = [['field' => 'productId', 'operator' => '=', 'value' => $productId]];
        $rows = $this->store()->findMany(self::MOVEMENTS_TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'createdAt', 'direction' => 'desc']],
            'limit' => $limit,
            'offset' => $offset,
        ]);
        $total = $this->store()->count(self::MOVEMENTS_TABLE, $where);

        return [
            'status' => 200,
            'body' => [
                'data' => array_map(self::toStockMovement(...), $rows),
                'total' => $total,
                'page' => $page,
                'limit' => $limit,
            ],
        ];
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function bulkUpdate(array $body, ?array $session): array
    {
        if (! self::sessionUserId($session)) {
            return $this->unauthorized();
        }
        if (! self::isInventoryAdmin($session)) {
            return $this->error(403, 'inventory.error.forbidden', 'Admin access required to manage inventory');
        }
        $adjustments = $body['adjustments'] ?? null;
        if (! is_array($adjustments) || ! array_is_list($adjustments) || $adjustments === []) {
            return $this->error(400, 'inventory.error.adjustmentsRequired', 'At least one adjustment is required');
        }

        $results = [];
        foreach ($adjustments as $adj) {
            $identity = ['productId' => is_array($adj) && isset($adj['productId']) && is_string($adj['productId']) ? $adj['productId'] : 'unknown'];
            if (is_array($adj) && isset($adj['variantId']) && is_string($adj['variantId'])) {
                $identity['variantId'] = $adj['variantId'];
            }
            if (! is_array($adj) || ! self::validAdjustment($adj) || ! is_string($adj['productId'] ?? null) || $adj['productId'] === '' || (int) $adj['quantity'] < 0) {
                $results[] = $identity + ['success' => false, 'error' => 'Invalid adjustment parameters'];

                continue;
            }
            try {
                $stock = $this->adjustStock($adj['productId'], $adj);
                $results[] = $identity + ['success' => true, 'stock' => $stock];
            } catch (RuntimeException $e) {
                $parts = explode('|', $e->getMessage(), 2);
                $key = $parts[0];
                $msg = match ($key) {
                    'inventory.error.insufficientStock' => 'Would drop below reserved quantity',
                    'inventory.error.insufficientStockSet' => 'Value is below reserved quantity',
                    'inventory.error.invalidAdjustment' => 'Invalid adjustment parameters',
                    default => 'Internal error processing adjustment',
                };
                $results[] = $identity + ['success' => false, 'error' => $msg];
            }
        }
        $succeeded = count(array_filter($results, static fn (array $r): bool => $r['success'] === true));

        return [
            'status' => 200,
            'body' => [
                'total' => count($adjustments),
                'succeeded' => $succeeded,
                'failed' => count($results) - $succeeded,
                'results' => $results,
            ],
        ];
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array<string,mixed>
     */
    public function adjustStock(string $productId, array $input): array
    {
        $variantId = isset($input['variantId']) && is_string($input['variantId']) ? $input['variantId'] : null;
        $type = (string) $input['type'];
        $count = (int) $input['quantity'];
        $reason = isset($input['reason']) && is_string($input['reason']) ? $input['reason'] : null;

        return $this->writeInventory(function () use ($productId, $variantId, $type, $count, $reason): array {
            $row = $this->store()->findOne(self::STOCK_TABLE, self::stockWhere($productId, $variantId));
            $previous = $row !== null ? (int) $row['total'] : 0;
            $total = match ($type) {
                'add' => $previous + $count,
                'remove' => $row !== null ? $previous - $count : 0,
                default => $count,
            };
            if ($total > self::MAX_STOCK) {
                throw new RuntimeException('inventory.error.invalidAdjustment|Stock exceeds the supported quantity', 400);
            }
            if ($row !== null && $total < (int) $row['reserved']) {
                if ($type === 'set') {
                    throw new RuntimeException('inventory.error.insufficientStockSet|Cannot set: value is below reserved quantity', 409);
                }
                throw new RuntimeException('inventory.error.insufficientStock|Cannot remove: would drop below reserved quantity', 409);
            }
            $now = self::isoNow();
            if ($row !== null) {
                $res = $this->store()->updateById(self::STOCK_TABLE, (string) $row['id'], ['total' => $total, 'updatedAt' => $now]);
                $row = $res['data'] ?? array_merge($row, ['total' => $total, 'updatedAt' => $now]);
            } else {
                $res = $this->store()->create(self::STOCK_TABLE, [
                    'productId' => $productId,
                    'variantId' => $variantId,
                    'total' => $total,
                    'reserved' => 0,
                    'lowStockThreshold' => 10,
                    'createdAt' => $now,
                    'updatedAt' => $now,
                ]);
                $row = $res['data'] ?? [];
            }
            $this->store()->create(self::MOVEMENTS_TABLE, [
                'productId' => $productId,
                'variantId' => $variantId,
                'type' => 'adjustment',
                'quantity' => $type === 'add' ? $count : ($type === 'remove' ? -$count : $total),
                'reason' => $reason,
                'referenceId' => null,
                'createdAt' => $now,
            ]);

            return self::toStockInfo($row);
        });
    }

    /** @param array<string,mixed> $input */
    private static function validAdjustment(array $input): bool
    {
        return isset($input['quantity'], $input['type'])
            && is_int($input['quantity'])
            && abs($input['quantity']) <= self::MAX_STOCK
            && is_string($input['type'])
            && in_array($input['type'], ['add', 'remove', 'set'], true)
            && (! array_key_exists('variantId', $input) || $input['variantId'] === null || is_string($input['variantId']))
            && (! array_key_exists('reason', $input) || $input['reason'] === null || is_string($input['reason']));
    }

    /**
     * @template T
     *
     * @param  callable():T  $work
     * @return T
     */
    private function writeInventory(callable $work): mixed
    {
        if (! $this->database->hasPool()) {
            return $work();
        }

        return $this->database->transaction(static fn (): mixed => $work());
    }

    /** @return list<array<string,mixed>> */
    private static function stockWhere(string $productId, ?string $variantId): array
    {
        return [
            ['field' => 'productId', 'operator' => '=', 'value' => $productId],
            ['field' => 'variantId', 'operator' => $variantId === null ? 'is_null' : '=', 'value' => $variantId],
        ];
    }

    /** @param array<string,mixed>|null $session */
    private static function sessionUserId(?array $session): ?string
    {
        if ($session === null || ! isset($session['userId']) || ! is_string($session['userId']) || $session['userId'] === '') {
            return null;
        }

        return $session['userId'];
    }

    /** @return array{status:int,body:array{error:string,errorKey:string}} */
    private function unauthorized(): array
    {
        return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
    }

    /** @return array{status:int,body:array{error:string,errorKey:string}} */
    private function error(int $status, string $key, string $default): array
    {
        return [
            'status' => $status,
            'body' => [
                'error' => $this->i18n->t($key, null, ['defaultValue' => $default]),
                'errorKey' => $key,
            ],
        ];
    }

    private function store(): DataStore
    {
        return $this->database->getStore();
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
