<?php

declare(strict_types=1);

namespace Molecule\Resources;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use Illuminate\Database\Connection;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\I18n;
use Throwable;

/**
 * Order management resource with status tracking, lifecycle transitions,
 * server-side catalog re-pricing, cancellation, refunds, and event history
 * (`@molecule/api-resource-order`).
 */
final class OrderResource
{
    public const int MAX_ORDER_CENTS = 999_999_999_999;

    private const int DEFAULT_LIMIT = 20;

    private const int MAX_LIMIT = 100;

    /** @var list<string> */
    public const array ORDER_STATUSES = [
        'pending',
        'confirmed',
        'processing',
        'shipped',
        'delivered',
        'cancelled',
        'refunded',
    ];

    /** @var array<string,list<string>> */
    public const array STATUS_TRANSITIONS = [
        'pending' => ['confirmed', 'cancelled'],
        'confirmed' => ['processing', 'cancelled'],
        'processing' => ['shipped', 'cancelled'],
        'shipped' => ['delivered'],
        'delivered' => ['refunded'],
        'cancelled' => [],
        'refunded' => [],
    ];

    /** @var list<string> */
    public const array MERCHANT_STATES = [
        'confirmed',
        'processing',
        'shipped',
        'delivered',
        'refunded',
    ];

    /** @var array<string,list<string>> */
    public const array BUYER_ALLOWED_TRANSITIONS = [
        'pending' => ['cancelled'],
        'confirmed' => [],
        'processing' => [],
        'shipped' => [],
        'delivered' => [],
        'cancelled' => [],
        'refunded' => [],
    ];

    /** @var list<array{field:string,direction:string}> */
    public const array ORDER_ITEMS_IN_ORDER = [
        ['field' => 'position', 'direction' => 'asc'],
        ['field' => 'id', 'direction' => 'asc'],
    ];

    private Database $database;

    private I18n $i18n;

    /** @var (Closure(array<string,mixed>,string,array<string,mixed>):bool)|null */
    private ?Closure $merchantAuthorizer = null;

    public function __construct(private readonly Bonds $bonds, ?I18n $i18n = null)
    {
        $this->database = new Database($bonds);
        $this->i18n = $i18n ?? new I18n($bonds);
    }

    /** @return list<string> */
    public static function schemaSql(string $driver = 'sqlite'): array
    {
        $now = $driver === 'pgsql' ? 'now()' : "(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))";
        $uuid = $driver === 'pgsql' ? 'UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL' : 'TEXT PRIMARY KEY NOT NULL';
        $json = $driver === 'pgsql' ? 'JSONB' : 'TEXT';
        $ts = $driver === 'pgsql' ? 'TIMESTAMPTZ' : 'TEXT';

        return [
            <<<SQL
            CREATE TABLE IF NOT EXISTS "orders" (
              "id" {$uuid},
              "userId" TEXT NOT NULL,
              "status" VARCHAR(20) NOT NULL DEFAULT 'pending'
                CHECK ("status" IN ('pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled', 'refunded')),
              "subtotal" NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK ("subtotal" >= 0),
              "tax" NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK ("tax" >= 0),
              "shipping" NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK ("shipping" >= 0),
              "discount" NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK ("discount" >= 0),
              "total" NUMERIC(12,2) NOT NULL DEFAULT 0,
              "shippingAddress" {$json},
              "billingAddress" {$json},
              "paymentId" VARCHAR(255),
              "notes" TEXT,
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              "updatedAt" {$ts} NOT NULL DEFAULT {$now}
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_orders_userId" ON "orders" ("userId")',
            'CREATE INDEX IF NOT EXISTS "idx_orders_status" ON "orders" ("status")',
            'CREATE INDEX IF NOT EXISTS "idx_orders_createdAt" ON "orders" ("createdAt" DESC)',
            <<<SQL
            CREATE TABLE IF NOT EXISTS "order_items" (
              "id" {$uuid},
              "orderId" TEXT NOT NULL REFERENCES "orders" ("id") ON DELETE CASCADE,
              "productId" VARCHAR(255) NOT NULL,
              "variantId" VARCHAR(255),
              "name" VARCHAR(255) NOT NULL,
              "price" NUMERIC(12,2) NOT NULL CHECK ("price" >= 0),
              "quantity" INTEGER NOT NULL DEFAULT 1 CHECK ("quantity" >= 1),
              "image" TEXT,
              "position" INTEGER NOT NULL DEFAULT 0 CHECK ("position" >= 0)
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_order_items_orderId" ON "order_items" ("orderId")',
            <<<SQL
            CREATE TABLE IF NOT EXISTS "order_events" (
              "id" {$uuid},
              "orderId" TEXT NOT NULL REFERENCES "orders" ("id") ON DELETE CASCADE,
              "status" VARCHAR(20) NOT NULL
                CHECK ("status" IN ('pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled', 'refunded')),
              "metadata" {$json},
              "createdAt" {$ts} NOT NULL DEFAULT {$now}
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_order_events_orderId" ON "order_events" ("orderId")',
        ];
    }

    public function createTables(?string $driver = null): void
    {
        $pool = $this->database->getPool();
        $resolved = $driver ?? $pool->getDriverName();
        if ($resolved === 'sqlite') {
            $pool->statement('PRAGMA foreign_keys = ON');
        }
        foreach (self::schemaSql($resolved) as $sql) {
            $pool->statement($sql);
        }
    }

    /** @param (callable(array<string,mixed>,string,array<string,mixed>):bool)|null $authorizer */
    public function setMerchantAuthorizer(?callable $authorizer): void
    {
        $this->merchantAuthorizer = $authorizer !== null ? Closure::fromCallable($authorizer) : null;
    }

    /** @return (Closure(array<string,mixed>,string,array<string,mixed>):bool)|null */
    public function getMerchantAuthorizer(): ?Closure
    {
        return $this->merchantAuthorizer;
    }

    /**
     * @param  array<string,mixed>  $orderRow
     * @param  array<string,mixed>  $req
     */
    public function canDriveOrderLifecycle(array $orderRow, string $userId, array $req = []): bool
    {
        if ($this->merchantAuthorizer === null) {
            return false;
        }

        return ($this->merchantAuthorizer)($orderRow, $userId, $req);
    }

    public static function orderCents(mixed $value): ?int
    {
        if (! is_int($value) && ! is_float($value)) {
            return null;
        }
        if (is_float($value) && ! is_finite($value)) {
            return null;
        }
        if ($value < 0 || $value > self::MAX_ORDER_CENTS / 100) {
            return null;
        }

        $str = strtolower((string) $value);
        $parts = explode('e', $str);
        $coeff = $parts[0];
        $exp = isset($parts[1]) ? (int) $parts[1] : 0;
        $scaled = (float) ($coeff.'e'.($exp + 2));

        return (int) round($scaled, 0, PHP_ROUND_HALF_UP);
    }

    /** @param list<array{price:int|float,quantity:int}> $items */
    public static function computeSubtotal(array $items): int|float
    {
        $sum = 0;
        foreach ($items as $item) {
            $sum += $item['price'] * $item['quantity'];
        }

        return $sum;
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    public static function toOrderItem(array $row): array
    {
        $item = [
            'id' => (string) $row['id'],
            'productId' => (string) $row['productId'],
            'name' => (string) $row['name'],
            'price' => self::num($row['price']),
            'quantity' => (int) $row['quantity'],
        ];
        if (isset($row['variantId']) && $row['variantId'] !== '') {
            $item['variantId'] = (string) $row['variantId'];
        }
        if (isset($row['image']) && $row['image'] !== '') {
            $item['image'] = (string) $row['image'];
        }

        return $item;
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    public static function toOrderEvent(array $row): array
    {
        $event = [
            'id' => (string) $row['id'],
            'orderId' => (string) $row['orderId'],
            'status' => (string) $row['status'],
            'createdAt' => (string) $row['createdAt'],
        ];
        $metadata = self::parseOrderObject($row['metadata'] ?? null);
        if ($metadata !== null) {
            $event['metadata'] = $metadata;
        }

        return $event;
    }

    /**
     * @param  array<string,mixed>  $orderRow
     * @param  list<array<string,mixed>>  $itemRows
     * @return array<string,mixed>
     */
    public static function assembleOrder(array $orderRow, array $itemRows): array
    {
        $order = [
            'id' => (string) $orderRow['id'],
            'userId' => (string) $orderRow['userId'],
            'status' => (string) $orderRow['status'],
            'items' => array_map(self::toOrderItem(...), $itemRows),
            'subtotal' => self::num($orderRow['subtotal']),
            'tax' => self::num($orderRow['tax']),
            'shipping' => self::num($orderRow['shipping']),
            'discount' => self::num($orderRow['discount']),
            'total' => self::num($orderRow['total']),
            'createdAt' => (string) $orderRow['createdAt'],
            'updatedAt' => (string) $orderRow['updatedAt'],
        ];

        $shippingAddress = self::parseOrderObject($orderRow['shippingAddress'] ?? null);
        if ($shippingAddress !== null) {
            $order['shippingAddress'] = $shippingAddress;
        }

        $billingAddress = self::parseOrderObject($orderRow['billingAddress'] ?? null);
        if ($billingAddress !== null) {
            $order['billingAddress'] = $billingAddress;
        }

        if (isset($orderRow['paymentId']) && $orderRow['paymentId'] !== '') {
            $order['paymentId'] = (string) $orderRow['paymentId'];
        }
        if (isset($orderRow['notes']) && $orderRow['notes'] !== '') {
            $order['notes'] = (string) $orderRow['notes'];
        }

        return $order;
    }

    /**
     * Dispatch an HTTP request against the order resource routes.
     *
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function handle(
        string $method,
        string $path,
        array $body = [],
        array $query = [],
        ?array $session = null,
    ): array {
        $upper = strtoupper($method);
        $cleanPath = '/'.trim($path, '/');

        if ($cleanPath === '/orders' && $upper === 'POST') {
            return $this->create($body, $session);
        }
        if ($cleanPath === '/orders' && $upper === 'GET') {
            return $this->list($query, $session);
        }
        if (preg_match('#^/orders/([^/]+)/status$#', $cleanPath, $m) === 1 && $upper === 'PUT') {
            return $this->updateStatus($m[1], $body, $session);
        }
        if (preg_match('#^/orders/([^/]+)/cancel$#', $cleanPath, $m) === 1 && $upper === 'POST') {
            return $this->cancel($m[1], $body, $session);
        }
        if (preg_match('#^/orders/([^/]+)/refund$#', $cleanPath, $m) === 1 && $upper === 'POST') {
            return $this->refund($m[1], $body, $session);
        }
        if (preg_match('#^/orders/([^/]+)/history$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->getHistory($m[1], $session);
        }
        if (preg_match('#^/orders/([^/]+)$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->read($m[1], $session);
        }

        return $this->error(404, 'order.error.notFound', 'Order not found');
    }

    /**
     * @param  array<string,mixed>  $input
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    public function create(array $input, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'order.error.unauthorized', 'Unauthorized');
        }

        $items = $input['items'] ?? null;
        if (! is_array($items) || ! array_is_list($items) || $items === []) {
            return $this->error(400, 'order.error.itemsRequired', 'At least one item is required');
        }

        /** @var list<array<string,mixed>> $validatedItems */
        $validatedItems = [];
        foreach ($items as $item) {
            if (
                ! is_array($item)
                || ! is_string($item['productId'] ?? null) || $item['productId'] === ''
                || ! is_string($item['name'] ?? null) || $item['name'] === ''
                || self::orderCents($item['price'] ?? null) === null
                || ! is_int($item['quantity'] ?? null)
                || $item['quantity'] < 1
                || $item['quantity'] > 2_147_483_647
            ) {
                return $this->error(
                    400,
                    'order.error.invalidItem',
                    'Each item must have productId, name, a non-negative price, and an integer quantity >= 1',
                );
            }
            $validatedItems[] = $item;
        }

        $discount = self::orderCents($input['discount'] ?? 0);
        $tax = self::orderCents($input['tax'] ?? 0);
        $shipping = self::orderCents($input['shipping'] ?? 0);
        if ($discount === null || $tax === null || $shipping === null) {
            return $this->error(400, 'order.error.invalidAmounts', 'discount, tax, and shipping must be non-negative');
        }

        try {
            $serverPrices = null;
            try {
                $serverPrices = $this->resolveServerUnitPrices($validatedItems);
            } catch (OrderUnknownProductException) {
                $this->bonds->getLogger()->warn('Order rejected: catalog product missing', ['userId' => $userId]);

                return $this->error(
                    400,
                    'order.error.unknownProduct',
                    'One or more items reference a product that is not available in the catalog',
                );
            }

            /** @var list<array{productId:string,variantId:?string,name:string,price:int,quantity:int,image:?string}> $pricedItems */
            $pricedItems = [];
            foreach ($validatedItems as $index => $item) {
                $unit = $serverPrices !== null ? $serverPrices[$index] : $item['price'];
                $cents = self::orderCents($unit);
                if ($cents === null) {
                    return $this->error(
                        400,
                        'order.error.unknownProduct',
                        'One or more items reference a product that is not available in the catalog',
                    );
                }
                $pricedItems[] = [
                    'productId' => (string) $item['productId'],
                    'variantId' => isset($item['variantId']) && is_string($item['variantId']) ? $item['variantId'] : null,
                    'name' => (string) $item['name'],
                    'price' => $cents,
                    'quantity' => (int) $item['quantity'],
                    'image' => isset($item['image']) && is_string($item['image']) ? $item['image'] : null,
                ];
            }

            $subtotal = self::computeSubtotal($pricedItems);
            $total = $subtotal - $discount + $tax + $shipping;
            if ($subtotal > self::MAX_ORDER_CENTS || abs($total) > self::MAX_ORDER_CENTS) {
                return [
                    'status' => 400,
                    'body' => [
                        'error' => 'The order amounts exceed the supported range',
                        'errorKey' => 'order.error.invalidAmounts',
                    ],
                ];
            }

            /** @var array{0:array<string,mixed>,1:list<array<string,mixed>>} $created */
            $created = $this->withTransaction(function () use ($userId, $subtotal, $tax, $shipping, $discount, $total, $input, $pricedItems): array {
                $store = $this->database->getStore();
                $orderResult = $store->create('orders', [
                    'userId' => $userId,
                    'status' => 'pending',
                    'subtotal' => $subtotal / 100,
                    'tax' => $tax / 100,
                    'shipping' => $shipping / 100,
                    'discount' => $discount / 100,
                    'total' => $total / 100,
                    'shippingAddress' => isset($input['shippingAddress']) && is_array($input['shippingAddress'])
                        ? json_encode($input['shippingAddress'], JSON_THROW_ON_ERROR)
                        : null,
                    'billingAddress' => isset($input['billingAddress']) && is_array($input['billingAddress'])
                        ? json_encode($input['billingAddress'], JSON_THROW_ON_ERROR)
                        : null,
                    'paymentId' => isset($input['paymentId']) && is_string($input['paymentId']) ? $input['paymentId'] : null,
                    'notes' => isset($input['notes']) && is_string($input['notes']) ? $input['notes'] : null,
                ]);
                /** @var array<string,mixed> $orderRow */
                $orderRow = $orderResult['data'];

                /** @var list<array<string,mixed>> $itemRows */
                $itemRows = [];
                foreach ($pricedItems as $position => $item) {
                    $itemResult = $store->create('order_items', [
                        'orderId' => $orderRow['id'],
                        'productId' => $item['productId'],
                        'variantId' => $item['variantId'],
                        'name' => $item['name'],
                        'price' => $item['price'] / 100,
                        'quantity' => $item['quantity'],
                        'image' => $item['image'],
                        'position' => $position,
                    ]);
                    /** @var array<string,mixed> $itemRow */
                    $itemRow = $itemResult['data'];
                    $itemRows[] = $itemRow;
                }

                $store->create('order_events', [
                    'orderId' => $orderRow['id'],
                    'status' => 'pending',
                    'metadata' => null,
                    'createdAt' => $orderRow['createdAt'],
                ]);

                return [$orderRow, $itemRows];
            });

            [$orderRow, $itemRows] = $created;
            $this->bonds->getLogger()->debug('Order created', ['orderId' => $orderRow['id'], 'userId' => $userId]);

            return ['status' => 201, 'body' => self::assembleOrder($orderRow, $itemRows)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to create order', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'order.error.createFailed', 'Failed to create order');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    public function list(array $query, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'order.error.unauthorized', 'Unauthorized');
        }

        try {
            $rawPage = isset($query['page']) && is_numeric($query['page']) ? (int) $query['page'] : 0;
            $page = max(1, $rawPage !== 0 ? $rawPage : 1);
            $rawLimit = isset($query['limit']) && is_numeric($query['limit']) ? (int) $query['limit'] : 0;
            $limit = min(self::MAX_LIMIT, max(1, $rawLimit !== 0 ? $rawLimit : self::DEFAULT_LIMIT));
            $offset = ($page - 1) * $limit;

            $where = [
                ['field' => 'userId', 'operator' => '=', 'value' => $userId],
            ];
            if (isset($query['status']) && is_string($query['status']) && $query['status'] !== '') {
                $where[] = ['field' => 'status', 'operator' => '=', 'value' => $query['status']];
            }

            $store = $this->database->getStore();
            $orderRows = $store->findMany('orders', [
                'where' => $where,
                'orderBy' => [['field' => 'createdAt', 'direction' => 'desc']],
                'limit' => $limit,
                'offset' => $offset,
            ]);
            $total = $store->count('orders', $where);

            $orders = [];
            foreach ($orderRows as $orderRow) {
                $itemRows = $store->findMany('order_items', [
                    'where' => [['field' => 'orderId', 'operator' => '=', 'value' => $orderRow['id']]],
                    'orderBy' => self::ORDER_ITEMS_IN_ORDER,
                ]);
                $orders[] = self::assembleOrder($orderRow, $itemRows);
            }

            return [
                'status' => 200,
                'body' => [
                    'data' => $orders,
                    'total' => $total,
                    'page' => $page,
                    'limit' => $limit,
                ],
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list orders', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'order.error.listFailed', 'Failed to list orders');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    public function read(string $id, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'order.error.unauthorized', 'Unauthorized');
        }

        try {
            $store = $this->database->getStore();
            $orderRow = $store->findById('orders', $id);
            if ($orderRow === null) {
                return $this->error(404, 'order.error.notFound', 'Order not found');
            }
            if ($orderRow['userId'] !== $userId) {
                return $this->error(403, 'order.error.forbidden', 'You do not have access to this order');
            }

            $itemRows = $store->findMany('order_items', [
                'where' => [['field' => 'orderId', 'operator' => '=', 'value' => $orderRow['id']]],
                'orderBy' => self::ORDER_ITEMS_IN_ORDER,
            ]);

            return ['status' => 200, 'body' => self::assembleOrder($orderRow, $itemRows)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to read order', ['orderId' => $id, 'error' => $error]);

            return $this->error(500, 'order.error.readFailed', 'Failed to read order');
        }
    }

    /**
     * @param  array<string,mixed>  $input
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    public function updateStatus(string $id, array $input, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'order.error.unauthorized', 'Unauthorized');
        }

        $nextStatus = $input['status'] ?? null;
        if (! is_string($nextStatus) || ! in_array($nextStatus, self::ORDER_STATUSES, true)) {
            return $this->error(400, 'order.error.invalidStatus', 'Invalid order status');
        }

        try {
            $store = $this->database->getStore();
            $orderRow = $store->findById('orders', $id);
            if ($orderRow === null) {
                return $this->error(404, 'order.error.notFound', 'Order not found');
            }

            $currentStatus = (string) $orderRow['status'];
            $buyerAllowed = in_array($nextStatus, self::BUYER_ALLOWED_TRANSITIONS[$currentStatus] ?? [], true);
            if ($buyerAllowed) {
                if ($orderRow['userId'] !== $userId) {
                    return $this->error(403, 'order.error.forbidden', 'You do not have access to this order');
                }
            } else {
                if (! $this->canDriveOrderLifecycle($orderRow, $userId, ['params' => ['id' => $id], 'body' => $input])) {
                    return $this->error(
                        403,
                        'order.error.merchantForbidden',
                        'Merchant authorization is required to manage this order',
                    );
                }
            }

            $allowed = self::STATUS_TRANSITIONS[$currentStatus] ?? [];
            if (! in_array($nextStatus, $allowed, true)) {
                return $this->error(
                    409,
                    'order.error.invalidTransition',
                    "Cannot transition from '{{from}}' to '{{to}}'",
                    ['from' => $currentStatus, 'to' => $nextStatus],
                );
            }

            /** @var array<string,mixed>|null $metadata */
            $metadata = isset($input['metadata']) && is_array($input['metadata']) ? $input['metadata'] : null;
            $updatedRow = $this->persistOrderStatus($orderRow, $nextStatus, $metadata);
            if ($updatedRow === null) {
                return $this->error(
                    409,
                    'order.error.invalidTransition',
                    "Cannot transition from '{{from}}' to '{{to}}'",
                    ['from' => $currentStatus, 'to' => $nextStatus],
                );
            }

            $itemRows = $store->findMany('order_items', [
                'where' => [['field' => 'orderId', 'operator' => '=', 'value' => $orderRow['id']]],
                'orderBy' => self::ORDER_ITEMS_IN_ORDER,
            ]);

            $this->bonds->getLogger()->debug('Order status updated', [
                'orderId' => $orderRow['id'],
                'from' => $currentStatus,
                'to' => $nextStatus,
            ]);

            return ['status' => 200, 'body' => self::assembleOrder($updatedRow, $itemRows)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to update order status', ['orderId' => $id, 'error' => $error]);

            return $this->error(500, 'order.error.updateStatusFailed', 'Failed to update order status');
        }
    }

    /**
     * @param  array<string,mixed>  $input
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    public function cancel(string $id, array $input, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'order.error.unauthorized', 'Unauthorized');
        }

        try {
            $store = $this->database->getStore();
            $orderRow = $store->findById('orders', $id);
            if ($orderRow === null) {
                return $this->error(404, 'order.error.notFound', 'Order not found');
            }

            $currentStatus = (string) $orderRow['status'];
            $buyerMayCancel = in_array('cancelled', self::BUYER_ALLOWED_TRANSITIONS[$currentStatus] ?? [], true);
            if ($buyerMayCancel) {
                if ($orderRow['userId'] !== $userId) {
                    return $this->error(403, 'order.error.forbidden', 'You do not have access to this order');
                }
            } else {
                if (! $this->canDriveOrderLifecycle($orderRow, $userId, ['params' => ['id' => $id], 'body' => $input])) {
                    return $this->error(
                        403,
                        'order.error.merchantForbidden',
                        'Merchant authorization is required to manage this order',
                    );
                }
            }

            $allowed = self::STATUS_TRANSITIONS[$currentStatus] ?? [];
            if (! in_array('cancelled', $allowed, true)) {
                return $this->error(
                    409,
                    'order.error.cannotCancel',
                    "Order cannot be cancelled from '{{status}}' status",
                    ['status' => $currentStatus],
                );
            }

            $metadata = isset($input['reason']) && is_string($input['reason']) && $input['reason'] !== ''
                ? ['reason' => $input['reason']]
                : null;
            $updatedRow = $this->persistOrderStatus($orderRow, 'cancelled', $metadata);
            if ($updatedRow === null) {
                return $this->error(
                    409,
                    'order.error.cannotCancel',
                    "Order cannot be cancelled from '{{status}}' status",
                    ['status' => $currentStatus],
                );
            }

            $itemRows = $store->findMany('order_items', [
                'where' => [['field' => 'orderId', 'operator' => '=', 'value' => $orderRow['id']]],
                'orderBy' => self::ORDER_ITEMS_IN_ORDER,
            ]);

            $this->bonds->getLogger()->debug('Order cancelled', [
                'orderId' => $orderRow['id'],
                'userId' => $userId,
                'reason' => $input['reason'] ?? null,
            ]);

            return ['status' => 200, 'body' => self::assembleOrder($updatedRow, $itemRows)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to cancel order', ['orderId' => $id, 'error' => $error]);

            return $this->error(500, 'order.error.cancelFailed', 'Failed to cancel order');
        }
    }

    /**
     * @param  array<string,mixed>  $input
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    public function refund(string $id, array $input, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'order.error.unauthorized', 'Unauthorized');
        }

        try {
            $store = $this->database->getStore();
            $orderRow = $store->findById('orders', $id);
            if ($orderRow === null) {
                return $this->error(404, 'order.error.notFound', 'Order not found');
            }

            if (! $this->canDriveOrderLifecycle($orderRow, $userId, ['params' => ['id' => $id], 'body' => $input])) {
                return $this->error(
                    403,
                    'order.error.merchantForbidden',
                    'Merchant authorization is required to manage this order',
                );
            }

            $currentStatus = (string) $orderRow['status'];
            $allowed = self::STATUS_TRANSITIONS[$currentStatus] ?? [];
            if (! in_array('refunded', $allowed, true)) {
                return $this->error(
                    409,
                    'order.error.cannotRefund',
                    "Order cannot be refunded from '{{status}}' status",
                    ['status' => $currentStatus],
                );
            }

            $total = (float) $orderRow['total'];
            $requested = array_key_exists('amount', $input) ? $input['amount'] : $total;
            $cents = self::orderCents($requested);
            if ($cents === null || $cents <= 0 || ($cents / 100) > $total) {
                return $this->error(
                    400,
                    'order.error.invalidRefundAmount',
                    'Refund amount must be between 0 and the order total',
                );
            }

            $refundAmount = $cents % 100 === 0 ? intdiv($cents, 100) : $cents / 100;
            $metadata = ['amount' => $refundAmount];
            if (isset($input['reason']) && is_string($input['reason']) && $input['reason'] !== '') {
                $metadata['reason'] = $input['reason'];
            }

            $updated = $this->persistOrderStatus($orderRow, 'refunded', $metadata);
            if ($updated === null) {
                return $this->error(
                    409,
                    'order.error.cannotRefund',
                    "Order cannot be refunded from '{{status}}' status",
                    ['status' => $currentStatus],
                );
            }

            $this->bonds->getLogger()->debug('Order refunded', [
                'orderId' => $orderRow['id'],
                'amount' => $refundAmount,
                'reason' => $input['reason'] ?? null,
            ]);

            return [
                'status' => 200,
                'body' => [
                    'orderId' => (string) $orderRow['id'],
                    'amount' => $refundAmount,
                    'status' => 'refunded',
                    'refundedAt' => (string) $updated['updatedAt'],
                ],
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to refund order', ['orderId' => $id, 'error' => $error]);

            return $this->error(500, 'order.error.refundFailed', 'Failed to refund order');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function getHistory(string $id, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'order.error.unauthorized', 'Unauthorized');
        }

        try {
            $store = $this->database->getStore();
            $orderRow = $store->findById('orders', $id);
            if ($orderRow === null) {
                return $this->error(404, 'order.error.notFound', 'Order not found');
            }
            if ($orderRow['userId'] !== $userId) {
                return $this->error(403, 'order.error.forbidden', 'You do not have access to this order');
            }

            $eventRows = $store->findMany('order_events', [
                'where' => [['field' => 'orderId', 'operator' => '=', 'value' => $orderRow['id']]],
                'orderBy' => [['field' => 'createdAt', 'direction' => 'asc']],
            ]);

            return ['status' => 200, 'body' => array_map(self::toOrderEvent(...), $eventRows)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to get order history', ['orderId' => $id, 'error' => $error]);

            return $this->error(500, 'order.error.historyFailed', 'Failed to get order history');
        }
    }

    /**
     * @param  array<string,mixed>  $order
     * @param  array<string,mixed>|null  $metadata
     * @return array<string,mixed>|null
     */
    private function persistOrderStatus(array $order, string $status, ?array $metadata = null): ?array
    {
        $prevMs = self::parseTimestampMs((string) ($order['updatedAt'] ?? ''));
        $nowMs = (int) floor(microtime(true) * 1000);
        $nextMs = max($nowMs, $prevMs !== null ? $prevMs + 1 : 0);
        $updatedAt = self::formatMs($nextMs);

        return $this->withTransaction(function () use ($order, $status, $metadata, $updatedAt): ?array {
            $store = $this->database->getStore();
            $changes = ['status' => $status, 'updatedAt' => $updatedAt];
            $mutation = $store->updateMany(
                'orders',
                [
                    ['field' => 'id', 'operator' => '=', 'value' => $order['id']],
                    ['field' => 'status', 'operator' => '=', 'value' => $order['status']],
                ],
                $changes,
            );
            if ($mutation['affected'] === 0) {
                return null;
            }
            $store->create('order_events', [
                'orderId' => $order['id'],
                'status' => $status,
                'metadata' => $metadata !== null ? json_encode($metadata, JSON_THROW_ON_ERROR) : null,
                'createdAt' => $updatedAt,
            ]);

            return array_merge($order, $changes);
        });
    }

    /**
     * @param  list<array<string,mixed>>  $items
     * @return list<int|float>|null
     */
    private function resolveServerUnitPrices(array $items): ?array
    {
        $store = $this->database->getStore();
        /** @var array<string,array<string,mixed>|null> $productCache */
        $productCache = [];
        /** @var array<string,array<string,mixed>|null> $variantCache */
        $variantCache = [];
        /** @var list<int|float> $resolved */
        $resolved = [];
        /** @var list<string> $missing */
        $missing = [];

        foreach ($items as $item) {
            $productId = (string) $item['productId'];
            if (! array_key_exists($productId, $productCache)) {
                try {
                    $fetched = $store->findOne('products', [['field' => 'id', 'operator' => '=', 'value' => $productId]]);
                } catch (Throwable $error) {
                    if (self::isMissingCatalogTable($error)) {
                        return null;
                    }
                    if ($error->getCode() !== '22P02') {
                        throw $error;
                    }
                    $fetched = null;
                }
                $productCache[$productId] = $fetched;
            }
            $product = $productCache[$productId];

            if ($product === null || ! empty($product['deletedAt'])) {
                $missing[] = $productId;

                continue;
            }

            $unitPrice = $product['price'] ?? null;
            if (isset($item['variantId']) && is_string($item['variantId']) && $item['variantId'] !== '') {
                $variantId = $item['variantId'];
                $variantKey = $productId."\0".$variantId;
                if (! array_key_exists($variantKey, $variantCache)) {
                    try {
                        $fetchedVariant = $store->findOne('product_variants', [
                            ['field' => 'id', 'operator' => '=', 'value' => $variantId],
                            ['field' => 'productId', 'operator' => '=', 'value' => $productId],
                        ]);
                    } catch (Throwable $error) {
                        if (! self::isMissingCatalogTable($error) && $error->getCode() !== '22P02') {
                            throw $error;
                        }
                        $fetchedVariant = null;
                    }
                    $variantCache[$variantKey] = $fetchedVariant;
                }
                $variant = $variantCache[$variantKey];
                if ($variant !== null && array_key_exists('price', $variant) && $variant['price'] !== null) {
                    $unitPrice = $variant['price'];
                }
            }

            $price = self::catalogPrice($unitPrice);
            if ($price === null) {
                $missing[] = $productId;

                continue;
            }
            $resolved[] = $price;
        }

        if ($missing !== []) {
            throw new OrderUnknownProductException(
                'Order references product(s) not available in the catalog: '.implode(', ', array_values(array_unique($missing))),
            );
        }

        return $resolved;
    }

    private static function catalogPrice(mixed $value): int|float|null
    {
        $amount = is_string($value) && preg_match('/^\d+(?:\.\d+)?$/', $value) === 1 ? (float) $value : $value;
        $cents = self::orderCents($amount);

        return $cents === null ? null : ($cents % 100 === 0 ? intdiv($cents, 100) : $cents / 100);
    }

    private static function isMissingCatalogTable(Throwable $error): bool
    {
        $code = (string) $error->getCode();
        if ($code === '42P01' || $code === 'ER_NO_SUCH_TABLE') {
            return true;
        }

        return preg_match('/no such table|relation "(?:products|product_variants)" does not exist/i', $error->getMessage()) === 1;
    }

    /**
     * @template T
     *
     * @param  Closure():T  $work
     * @return T
     */
    private function withTransaction(Closure $work): mixed
    {
        if ($this->database->hasPool()) {
            return $this->database->getPool()->transaction(static fn (Connection $_conn): mixed => $work());
        }

        return $work();
    }

    /** @return array<string,mixed>|null */
    private static function parseOrderObject(mixed $raw): ?array
    {
        $value = $raw;
        if (is_string($raw)) {
            try {
                $value = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);
            } catch (Throwable) {
                return null;
            }
        }

        return is_array($value) && ! array_is_list($value) ? $value : null;
    }

    private static function num(mixed $value): int|float
    {
        $f = (float) $value;
        if (is_finite($f) && floor($f) === $f && $f >= PHP_INT_MIN && $f <= PHP_INT_MAX) {
            return (int) $f;
        }

        return $f;
    }

    private static function parseTimestampMs(string $ts): ?int
    {
        if ($ts === '') {
            return null;
        }
        try {
            $dt = new DateTimeImmutable($ts);

            return ((int) $dt->format('U')) * 1000 + (int) $dt->format('v');
        } catch (Throwable) {
            return null;
        }
    }

    private static function formatMs(int $ms): string
    {
        $sec = intdiv($ms, 1000);
        $rem = $ms % 1000;
        if ($rem < 0) {
            $rem += 1000;
            $sec -= 1;
        }
        $dt = (new DateTimeImmutable('@'.$sec))->setTimezone(new DateTimeZone('UTC'));

        return $dt->format('Y-m-d\TH:i:s').sprintf('.%03dZ', $rem);
    }

    /** @param array<string,mixed>|null $session */
    private static function sessionUserId(?array $session): ?string
    {
        $id = $session['userId'] ?? null;

        return is_string($id) && $id !== '' ? $id : null;
    }

    /**
     * @param  array<string,mixed>|null  $vars
     * @return array{status:int,body:array<string,mixed>}
     */
    private function error(int $status, string $errorKey, string $defaultValue, ?array $vars = null): array
    {
        return [
            'status' => $status,
            'body' => [
                'error' => $this->i18n->t($errorKey, $vars, ['defaultValue' => $defaultValue]),
                'errorKey' => $errorKey,
            ],
        ];
    }
}
