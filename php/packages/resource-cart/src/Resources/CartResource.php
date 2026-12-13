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
use Symfony\Component\HttpFoundation\Response;
use Throwable;

/**
 * User-scoped singleton shopping cart resource (`@molecule/api-resource-cart`).
 */
final readonly class CartResource
{
    public const string CARTS_TABLE = 'carts';

    public const string ITEMS_TABLE = 'cart_items';

    public const string COUPONS_TABLE = 'coupons';

    public const int MAX_QUANTITY = 2_147_483_647;

    public const float MAX_PRICE = 99_999_999.99;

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
CREATE TABLE IF NOT EXISTS "coupons" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "code" TEXT NOT NULL UNIQUE CHECK (length("code") > 0),
  "type" TEXT NOT NULL CHECK ("type" IN ('percentage', 'fixed')),
  "value" REAL NOT NULL CHECK ("value" >= 0),
  "active" INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "carts" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "userId" TEXT NOT NULL CHECK (length("userId") > 0),
  "coupon" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "carts_userId_idx" ON "carts" ("userId");

CREATE TABLE IF NOT EXISTS "cart_items" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "cartId" TEXT NOT NULL REFERENCES "carts"("id") ON DELETE CASCADE,
  "productId" TEXT NOT NULL,
  "variantId" TEXT,
  "name" TEXT NOT NULL,
  "price" REAL NOT NULL CHECK ("price" >= 0),
  "quantity" INTEGER NOT NULL DEFAULT 1 CHECK ("quantity" >= 1),
  "image" TEXT,
  "metadata" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "cart_items_cartId_idx" ON "cart_items" ("cartId", "createdAt");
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
            ['method' => 'get', 'path' => '/cart', 'handler' => 'getCart', 'middlewares' => ['authenticate']],
            ['method' => 'post', 'path' => '/cart/items', 'handler' => 'addItem', 'middlewares' => ['authenticate']],
            ['method' => 'put', 'path' => '/cart/items/:itemId', 'handler' => 'updateQuantity', 'middlewares' => ['authenticate']],
            ['method' => 'delete', 'path' => '/cart/items/:itemId', 'handler' => 'removeItem', 'middlewares' => ['authenticate']],
            ['method' => 'delete', 'path' => '/cart', 'handler' => 'clearCart', 'middlewares' => ['authenticate']],
            ['method' => 'post', 'path' => '/cart/coupon', 'handler' => 'applyCoupon', 'middlewares' => ['authenticate', 'rateLimitCoupon']],
            ['method' => 'delete', 'path' => '/cart/coupon', 'handler' => 'removeCoupon', 'middlewares' => ['authenticate']],
            ['method' => 'get', 'path' => '/cart/summary', 'handler' => 'getCartSummary', 'middlewares' => ['authenticate']],
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    public static function toCartItem(array $row): array
    {
        $item = [
            'id' => (string) ($row['id'] ?? ''),
            'productId' => (string) ($row['productId'] ?? ''),
            'name' => (string) ($row['name'] ?? ''),
            'price' => self::cleanNumber((float) ($row['price'] ?? 0)),
            'quantity' => (int) ($row['quantity'] ?? 0),
        ];
        if (isset($row['variantId']) && $row['variantId'] !== '') {
            $item['variantId'] = (string) $row['variantId'];
        }
        if (isset($row['image']) && $row['image'] !== '') {
            $item['image'] = (string) $row['image'];
        }
        $meta = self::storedObject($row['metadata'] ?? null);
        if ($meta !== null) {
            $item['metadata'] = $meta;
        }

        return $item;
    }

    /** @param list<array<string,mixed>> $items */
    public static function computeSubtotal(array $items): int|float
    {
        $cents = 0;
        foreach ($items as $item) {
            $priceCents = self::toCents((float) ($item['price'] ?? 0));
            $cents += $priceCents * (int) ($item['quantity'] ?? 0);
        }

        return self::cleanNumber($cents / 100);
    }

    /** @param array<string,mixed>|null $coupon */
    public static function computeDiscount(?array $coupon, int|float $subtotal): int|float
    {
        if ($coupon === null || ! isset($coupon['value']) || (! is_int($coupon['value']) && ! is_float($coupon['value']) && ! is_numeric($coupon['value']))) {
            return 0;
        }
        $val = (float) $coupon['value'];
        if (! is_finite($val) || $val < 0) {
            return 0;
        }
        $subtotalCents = self::toCents((float) $subtotal);
        $discountCents = ($coupon['type'] ?? '') === 'percentage'
            ? (int) round(($subtotalCents * $val) / 100, 0, PHP_ROUND_HALF_UP)
            : self::toCents($val);
        $clamped = min($subtotalCents, max(0, $discountCents));

        return self::cleanNumber($clamped / 100);
    }

    public static function computeTax(int|float $taxableAmount): int
    {
        return 0;
    }

    /**
     * @param  array<string,mixed>  $cartRow
     * @param  list<array<string,mixed>>  $itemRows
     * @return array<string,mixed>
     */
    public static function assembleCart(array $cartRow, array $itemRows): array
    {
        $items = array_map(self::toCartItem(...), $itemRows);
        $coupon = self::storedObject($cartRow['coupon'] ?? null);
        $subtotal = self::computeSubtotal($items);
        $discount = self::computeDiscount($coupon, $subtotal);
        $taxableCents = self::toCents((float) $subtotal) - self::toCents((float) $discount);
        $tax = self::computeTax($taxableCents / 100);
        $total = self::cleanNumber(($taxableCents + self::toCents((float) $tax)) / 100);

        $cart = [
            'id' => (string) ($cartRow['id'] ?? ''),
            'userId' => (string) ($cartRow['userId'] ?? ''),
            'items' => $items,
            'subtotal' => $subtotal,
            'discount' => $discount,
            'tax' => $tax,
            'total' => $total,
            'updatedAt' => (string) ($cartRow['updatedAt'] ?? ''),
        ];
        if ($coupon !== null) {
            $cart['coupon'] = $coupon;
        }

        return $cart;
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{status:int,body:mixed}
     */
    public function dispatch(string $method, string $path, array $body = [], ?string $userId = null): array
    {
        $upper = strtoupper($method);
        $trimmed = rtrim($path, '/');

        if ($upper === 'GET' && $trimmed === '/cart') {
            return $this->getCart($userId);
        }
        if ($upper === 'GET' && $trimmed === '/cart/summary') {
            return $this->getCartSummary($userId);
        }
        if ($upper === 'POST' && $trimmed === '/cart/items') {
            return $this->addItem($body, $userId);
        }
        if ($upper === 'PUT' && preg_match('#^/cart/items/([^/]+)$#', $trimmed, $m) === 1) {
            return $this->updateQuantity(rawurldecode($m[1]), $body, $userId);
        }
        if ($upper === 'DELETE' && preg_match('#^/cart/items/([^/]+)$#', $trimmed, $m) === 1) {
            return $this->removeItem(rawurldecode($m[1]), $userId);
        }
        if ($upper === 'DELETE' && $trimmed === '/cart') {
            return $this->clearCart($userId);
        }
        if ($upper === 'POST' && $trimmed === '/cart/coupon') {
            return $this->applyCoupon($body, $userId);
        }
        if ($upper === 'DELETE' && $trimmed === '/cart/coupon') {
            return $this->removeCoupon($userId);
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
        $userId = $request->attributes->get('userId');
        $result = $this->dispatch(
            $request->method(),
            $request->getPathInfo(),
            $body,
            is_string($userId) && $userId !== '' ? $userId : null,
        );
        if ($result['status'] === 204) {
            return new Response('', 204);
        }

        return new JsonResponse($result['body'], $result['status']);
    }

    /** @return array{status:int,body:mixed} */
    public function getCart(?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }
        try {
            $cart = $this->withOwner($userId, fn (): array => $this->readCart($this->requireCart($userId)));

            return ['status' => 200, 'body' => $cart];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to get cart', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'cart.error.getFailed', 'Failed to get cart');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{status:int,body:mixed}
     */
    public function addItem(array $body, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }
        $productId = $body['productId'] ?? null;
        $name = $body['name'] ?? null;
        $price = $body['price'] ?? null;
        $quantity = $body['quantity'] ?? null;
        $variantId = $body['variantId'] ?? null;
        $image = $body['image'] ?? null;
        $metadata = $body['metadata'] ?? null;

        if (
            ! is_string($productId) || $productId === ''
            || ! is_string($name) || $name === ''
            || $price === null
            || $quantity === null
            || ($variantId !== null && ! is_string($variantId))
            || ($image !== null && ! is_string($image))
            || ($metadata !== null && (! is_array($metadata) || ($metadata !== [] && array_is_list($metadata))))
        ) {
            return $this->error(400, 'cart.error.itemRequired', 'productId, name, price, and quantity are required');
        }
        if ((! is_int($price) && ! is_float($price)) || ! is_finite((float) $price) || $price < 0 || $price > self::MAX_PRICE) {
            return $this->error(400, 'cart.error.invalidPrice', 'Price must be a non-negative number');
        }
        if (! is_int($quantity) || $quantity < 1 || $quantity > self::MAX_QUANTITY) {
            return $this->error(400, 'cart.error.invalidQuantity', 'Quantity must be an integer of at least 1');
        }

        try {
            $result = $this->withOwner($userId, function () use ($userId, $productId, $name, $price, $quantity, $variantId, $image, $metadata): ?array {
                $cart = $this->requireCart($userId);
                $variant = is_string($variantId) && $variantId !== '' ? $variantId : null;
                $existing = $this->store()->findOne(self::ITEMS_TABLE, [
                    ['field' => 'cartId', 'operator' => '=', 'value' => $cart['id']],
                    ['field' => 'productId', 'operator' => '=', 'value' => $productId],
                    ['field' => 'variantId', 'operator' => $variant === null ? 'is_null' : '=', 'value' => $variant],
                ]);
                if ($existing !== null) {
                    $nextQty = (int) $existing['quantity'] + $quantity;
                    if ($nextQty > self::MAX_QUANTITY) {
                        return null;
                    }
                    $this->store()->updateById(self::ITEMS_TABLE, (string) $existing['id'], ['quantity' => $nextQty]);
                } else {
                    $roundedPrice = round((float) $price, 2, PHP_ROUND_HALF_UP);
                    $this->store()->create(self::ITEMS_TABLE, [
                        'cartId' => $cart['id'],
                        'productId' => $productId,
                        'variantId' => $variant,
                        'name' => $name,
                        'price' => $roundedPrice,
                        'quantity' => $quantity,
                        'image' => $image,
                        'metadata' => is_array($metadata) ? json_encode($metadata === [] ? (object) [] : $metadata, JSON_THROW_ON_ERROR) : null,
                        'createdAt' => self::isoNow(),
                    ]);
                }

                return $this->updateCart($cart);
            });

            if ($result === null) {
                return $this->error(400, 'cart.error.invalidQuantity', 'Quantity must be an integer of at least 1');
            }

            return ['status' => 201, 'body' => $result];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to add item to cart', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'cart.error.addItemFailed', 'Failed to add item to cart');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{status:int,body:mixed}
     */
    public function updateQuantity(string $itemId, array $body, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }
        $quantity = $body['quantity'] ?? null;
        if (! is_int($quantity) || $quantity < 1 || $quantity > self::MAX_QUANTITY) {
            return $this->error(400, 'cart.error.invalidQuantity', 'Quantity must be an integer of at least 1');
        }
        try {
            $cart = $this->changeItem($userId, $itemId, function (string $id) use ($quantity): void {
                $this->store()->updateById(self::ITEMS_TABLE, $id, ['quantity' => $quantity]);
            });
            if ($cart === 'cart-missing') {
                return $this->error(404, 'cart.error.notFound', 'Cart not found');
            }
            if ($cart === 'item-missing') {
                return $this->error(404, 'cart.error.itemNotFound', 'Cart item not found');
            }

            return ['status' => 200, 'body' => $cart];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to update cart item quantity', ['userId' => $userId, 'itemId' => $itemId, 'error' => $error]);

            return $this->error(500, 'cart.error.updateFailed', 'Failed to update cart item');
        }
    }

    /** @return array{status:int,body:mixed} */
    public function removeItem(string $itemId, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }
        try {
            $cart = $this->changeItem($userId, $itemId, function (string $id): void {
                $this->store()->deleteById(self::ITEMS_TABLE, $id);
            });
            if ($cart === 'cart-missing') {
                return $this->error(404, 'cart.error.notFound', 'Cart not found');
            }
            if ($cart === 'item-missing') {
                return $this->error(404, 'cart.error.itemNotFound', 'Cart item not found');
            }

            return ['status' => 200, 'body' => $cart];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to remove cart item', ['userId' => $userId, 'itemId' => $itemId, 'error' => $error]);

            return $this->error(500, 'cart.error.removeItemFailed', 'Failed to remove item from cart');
        }
    }

    /** @return array{status:int,body:mixed} */
    public function clearCart(?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }
        try {
            $this->withOwner($userId, function () use ($userId): void {
                $cart = $this->findCart($userId);
                if ($cart === null) {
                    return;
                }
                $items = $this->store()->findMany(self::ITEMS_TABLE, [
                    'where' => [['field' => 'cartId', 'operator' => '=', 'value' => $cart['id']]],
                ]);
                foreach ($items as $item) {
                    $this->store()->deleteById(self::ITEMS_TABLE, (string) $item['id']);
                }
                $this->store()->updateById(self::CARTS_TABLE, (string) $cart['id'], [
                    'coupon' => null,
                    'updatedAt' => self::isoNow(),
                ]);
            });

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to clear cart', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'cart.error.clearFailed', 'Failed to clear cart');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{status:int,body:mixed}
     */
    public function applyCoupon(array $body, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }
        $code = $body['code'] ?? null;
        if (! is_string($code) || $code === '') {
            return $this->error(400, 'cart.error.couponCodeRequired', 'Coupon code is required');
        }
        try {
            $cart = $this->withOwner($userId, function () use ($userId, $code): ?array {
                $coupon = $this->store()->findOne(self::COUPONS_TABLE, [
                    ['field' => 'code', 'operator' => '=', 'value' => $code],
                    ['field' => 'active', 'operator' => '=', 'value' => true],
                ]);
                if ($coupon === null) {
                    return null;
                }

                return $this->updateCart($this->requireCart($userId), [
                    'coupon' => json_encode([
                        'code' => (string) $coupon['code'],
                        'type' => (string) $coupon['type'],
                        'value' => self::cleanNumber((float) $coupon['value']),
                    ], JSON_THROW_ON_ERROR),
                ]);
            });
            if ($cart === null) {
                return $this->error(404, 'cart.error.couponNotFound', 'Coupon not found or inactive');
            }

            return ['status' => 200, 'body' => $cart];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to apply coupon', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'cart.error.applyCouponFailed', 'Failed to apply coupon');
        }
    }

    /** @return array{status:int,body:mixed} */
    public function removeCoupon(?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }
        try {
            $cart = $this->withOwner($userId, function () use ($userId): ?array {
                $existing = $this->findCart($userId);

                return $existing !== null ? $this->updateCart($existing, ['coupon' => null]) : null;
            });
            if ($cart === null) {
                return $this->error(404, 'cart.error.notFound', 'Cart not found');
            }

            return ['status' => 200, 'body' => $cart];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to remove coupon', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'cart.error.removeCouponFailed', 'Failed to remove coupon');
        }
    }

    /** @return array{status:int,body:mixed} */
    public function getCartSummary(?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }
        try {
            $cart = $this->withOwner($userId, function () use ($userId): ?array {
                $existing = $this->findCart($userId);

                return $existing !== null ? $this->readCart($existing) : null;
            });
            if ($cart === null) {
                return ['status' => 200, 'body' => ['itemCount' => 0, 'uniqueItems' => 0, 'subtotal' => 0, 'total' => 0]];
            }
            $itemCount = 0;
            /** @var list<array<string,mixed>> $items */
            $items = $cart['items'];
            foreach ($items as $item) {
                $itemCount += (int) $item['quantity'];
            }

            return [
                'status' => 200,
                'body' => [
                    'itemCount' => $itemCount,
                    'uniqueItems' => count($items),
                    'subtotal' => $cart['subtotal'],
                    'total' => $cart['total'],
                ],
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to get cart summary', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'cart.error.summaryFailed', 'Failed to get cart summary');
        }
    }

    /** @return array<string,mixed>|null */
    private function findCart(string $owner): ?array
    {
        $rows = $this->store()->findMany(self::CARTS_TABLE, [
            'where' => [['field' => 'userId', 'operator' => '=', 'value' => $owner]],
            'orderBy' => [
                ['field' => 'createdAt', 'direction' => 'asc'],
                ['field' => 'id', 'direction' => 'asc'],
            ],
            'limit' => 1,
        ]);

        return $rows[0] ?? null;
    }

    /** @return array<string,mixed> */
    private function requireCart(string $owner): array
    {
        $existing = $this->findCart($owner);
        if ($existing !== null) {
            return $existing;
        }
        $now = self::isoNow();
        $created = $this->store()->create(self::CARTS_TABLE, [
            'userId' => $owner,
            'createdAt' => $now,
            'updatedAt' => $now,
        ]);

        return $created['data'] ?? [];
    }

    /**
     * @param  array<string,mixed>  $cart
     * @return array<string,mixed>
     */
    private function readCart(array $cart): array
    {
        $items = $this->store()->findMany(self::ITEMS_TABLE, [
            'where' => [['field' => 'cartId', 'operator' => '=', 'value' => $cart['id']]],
            'orderBy' => [
                ['field' => 'createdAt', 'direction' => 'asc'],
                ['field' => 'id', 'direction' => 'asc'],
            ],
        ]);

        return self::assembleCart($cart, $items);
    }

    /**
     * @param  array<string,mixed>  $cart
     * @param  array<string,mixed>  $fields
     * @return array<string,mixed>
     */
    private function updateCart(array $cart, array $fields = []): array
    {
        $this->store()->updateById(self::CARTS_TABLE, (string) $cart['id'], $fields + ['updatedAt' => self::isoNow()]);
        $current = $this->store()->findOne(self::CARTS_TABLE, [['field' => 'id', 'operator' => '=', 'value' => $cart['id']]]);

        return $this->readCart($current ?? $cart);
    }

    /**
     * @param  callable(string):void  $mutate
     * @return array<string,mixed>|string
     */
    private function changeItem(string $owner, string $itemId, callable $mutate): array|string
    {
        return $this->withOwner($owner, function () use ($owner, $itemId, $mutate): array|string {
            $cart = $this->findCart($owner);
            if ($cart === null) {
                return 'cart-missing';
            }
            $id = $itemId;
            if ($this->database->hasPool()) {
                $stripped = preg_replace('/^(?:urn:uuid:|uuid:)/', '', $itemId) ?? $itemId;
                $stripped = trim($stripped, '{}');
                $digits = str_replace('-', '', $stripped);
                if (preg_match('/^[a-f\d]{32}$/i', $digits) !== 1) {
                    return 'item-missing';
                }
                $id = strtolower(substr($digits, 0, 8).'-'.substr($digits, 8, 4).'-'.substr($digits, 12, 4).'-'.substr($digits, 16, 4).'-'.substr($digits, 20, 12));
            }
            $item = $this->store()->findById(self::ITEMS_TABLE, $id);
            if ($item === null || (string) $item['cartId'] !== (string) $cart['id']) {
                return 'item-missing';
            }
            $mutate($id);

            return $this->updateCart($cart);
        });
    }

    /**
     * @template T
     *
     * @param  callable():T  $work
     * @return T
     */
    private function withOwner(string $owner, callable $work): mixed
    {
        if (! $this->database->hasPool()) {
            return $work();
        }

        return $this->database->transaction(static fn (): mixed => $work());
    }

    /** @return array{status:int,body:array{error:string,errorKey:string}} */
    private function unauthorized(): array
    {
        return $this->error(401, 'cart.error.unauthorized', 'Unauthorized');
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

    /** @return array<string,mixed>|null */
    private static function storedObject(mixed $value): ?array
    {
        if (is_array($value) && ($value === [] || ! array_is_list($value))) {
            return $value;
        }
        if (is_string($value) && $value !== '') {
            $decoded = json_decode($value, true);
            if (is_array($decoded) && ($decoded === [] || ! array_is_list($decoded))) {
                return $decoded;
            }
        }

        return null;
    }

    private static function toCents(float $amount): int
    {
        return (int) round($amount * 100, 0, PHP_ROUND_HALF_UP);
    }

    private static function cleanNumber(float $value): int|float
    {
        return floor($value) === $value ? (int) $value : round($value, 2);
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
