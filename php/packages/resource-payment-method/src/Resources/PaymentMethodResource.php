<?php

declare(strict_types=1);

namespace Molecule\Resources;

use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\I18n;
use Ramsey\Uuid\Uuid;
use RuntimeException;
use Throwable;

/**
 * Saved payment-method resource wrapping SetupIntent, attachment, listing,
 * per-user default selection, and detachment (`@molecule/api-resource-payment-method`).
 */
final class PaymentMethodResource
{
    public const string PROVIDER_NAME = 'stripe';

    public const string TABLE_NAME = 'payment_methods';

    private const string CUSTOMERS_TABLE = 'payment_method_customers';

    private Database $database;

    private I18n $i18n;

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
        $ts = $driver === 'pgsql' ? 'TIMESTAMPTZ' : 'TEXT';
        $boolDefault = $driver === 'pgsql' ? 'BOOLEAN NOT NULL DEFAULT false' : 'INTEGER NOT NULL DEFAULT 0';
        $whereDefault = $driver === 'pgsql' ? '"isDefault" = true' : '"isDefault" = 1';

        return [
            <<<'SQL'
            CREATE TABLE IF NOT EXISTS "payment_method_customers" (
              "userId" TEXT NOT NULL,
              "provider" TEXT NOT NULL,
              "customerId" TEXT NOT NULL,
              PRIMARY KEY ("userId", "provider"),
              UNIQUE ("provider", "customerId")
            )
            SQL,
            <<<SQL
            CREATE TABLE IF NOT EXISTS "payment_methods" (
              "id" {$uuid},
              "userId" TEXT NOT NULL,
              "provider" TEXT NOT NULL,
              "providerCustomerId" TEXT NOT NULL,
              "providerPaymentMethodId" TEXT NOT NULL,
              "last4" TEXT NOT NULL,
              "brand" TEXT NOT NULL,
              "expMonth" INTEGER NOT NULL CHECK ("expMonth" BETWEEN 1 AND 12),
              "expYear" INTEGER NOT NULL CHECK ("expYear" > 0),
              "isDefault" {$boolDefault},
              "createdAt" {$ts} NOT NULL DEFAULT {$now}
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "payment_methods_userId_idx" ON "payment_methods" ("userId")',
            'CREATE INDEX IF NOT EXISTS "payment_methods_provider_idx" ON "payment_methods" ("provider")',
            'CREATE UNIQUE INDEX IF NOT EXISTS "payment_methods_providerPaymentMethodId_idx" ON "payment_methods" ("providerPaymentMethodId")',
            "CREATE UNIQUE INDEX IF NOT EXISTS \"payment_methods_userId_default_idx\" ON \"payment_methods\" (\"userId\") WHERE {$whereDefault}",
        ];
    }

    public function createTables(?string $driver = null): void
    {
        $pool = $this->database->getPool();
        $resolved = $driver ?? $pool->getDriverName();
        foreach (self::schemaSql($resolved) as $sql) {
            $pool->statement($sql);
        }
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    public static function toPaymentMethod(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'userId' => (string) $row['userId'],
            'provider' => (string) $row['provider'],
            'providerCustomerId' => (string) $row['providerCustomerId'],
            'providerPaymentMethodId' => (string) $row['providerPaymentMethodId'],
            'last4' => (string) $row['last4'],
            'brand' => (string) $row['brand'],
            'expMonth' => (int) $row['expMonth'],
            'expYear' => (int) $row['expYear'],
            'isDefault' => (bool) $row['isDefault'],
            'createdAt' => (string) $row['createdAt'],
        ];
    }

    /**
     * @return array{id:string,clientSecret:string,customerId:string,provider:string}
     */
    public function createSetupIntent(string $userId): array
    {
        $provider = $this->getPaymentsProvider();
        if (! is_object($provider) || ! is_callable([$provider, 'createSetupIntent'])) {
            throw new PaymentMethodError(
                503,
                'setupIntentFailed',
                'A payment method setup provider is not configured.',
            );
        }

        return $this->withOwnerTransaction($userId, function () use ($userId, $provider): array {
            $stored = $this->findStoredCustomer($userId);
            $customerId = $stored !== null ? (string) $stored['customerId'] : $this->findExistingCustomerId($userId);
            $window = (int) floor((microtime(true) * 1000) / 300_000);
            $idempotencyKey = hash('sha256', "payment-method-intent:{$userId}:{$window}");
            $create = [$provider, 'createSetupIntent'];
            /** @var array<string,mixed> $intent */
            $intent = $create([
                'customerId' => $customerId,
                'idempotencyKey' => $idempotencyKey,
                'metadata' => ['userId' => $userId],
            ]);

            $intentCustomerId = $intent['customerId'] ?? null;
            $clientSecret = $intent['clientSecret'] ?? null;
            $intentId = $intent['id'] ?? null;
            if (
                ! is_string($intentCustomerId) || $intentCustomerId === ''
                || ($customerId !== null && $customerId !== $intentCustomerId)
                || ! is_string($clientSecret) || $clientSecret === ''
                || ! is_string($intentId) || $intentId === ''
            ) {
                throw new PaymentMethodError(
                    502,
                    'setupIntentFailed',
                    'The payment provider returned an invalid setup intent.',
                );
            }

            if ($stored === null) {
                $result = $this->database->getStore()->create(self::CUSTOMERS_TABLE, [
                    'userId' => $userId,
                    'provider' => self::PROVIDER_NAME,
                    'customerId' => $intentCustomerId,
                ]);
                $savedCustomer = is_array($result['data'] ?? null) ? ($result['data']['customerId'] ?? null) : null;
                if ($savedCustomer !== $intentCustomerId) {
                    throw new PaymentMethodError(
                        409,
                        'setupIntentFailed',
                        'The payment provider customer has changed.',
                    );
                }
            }

            return [
                'id' => $intentId,
                'clientSecret' => $clientSecret,
                'customerId' => $intentCustomerId,
                'provider' => self::PROVIDER_NAME,
            ];
        });
    }

    /** @return array<string,mixed> */
    public function attachPaymentMethod(string $userId, string $providerPaymentMethodId): array
    {
        $provider = $this->getPaymentsProvider();
        if (! is_object($provider) || ! is_callable([$provider, 'getPaymentMethod'])) {
            throw new PaymentMethodError(
                503,
                'attachFailed',
                'A payment method provider is not configured.',
            );
        }

        return $this->withOwnerTransaction($userId, function () use ($userId, $providerPaymentMethodId, $provider): array {
            $stored = $this->findStoredCustomer($userId);
            $customerId = $stored !== null ? (string) $stored['customerId'] : $this->findExistingCustomerId($userId);
            $fetchMethod = [$provider, 'getPaymentMethod'];
            /** @var array<string,mixed>|null $pm */
            $pm = $fetchMethod($providerPaymentMethodId);

            if (
                $customerId === null
                || ! is_array($pm)
                || ($pm['id'] ?? null) !== $providerPaymentMethodId
                || ($pm['customerId'] ?? null) !== $customerId
            ) {
                throw new PaymentMethodError(404, 'notFound', 'Payment method not found.');
            }

            $store = $this->database->getStore();
            $existing = $store->findOne(self::TABLE_NAME, [
                ['field' => 'providerPaymentMethodId', 'operator' => '=', 'value' => $providerPaymentMethodId],
            ]);
            if ($existing !== null) {
                if ($existing['userId'] !== $userId) {
                    throw new PaymentMethodError(404, 'notFound', 'Payment method not found.');
                }

                return self::toPaymentMethod($existing);
            }

            $existingForUser = $store->findMany(self::TABLE_NAME, [
                'where' => [
                    ['field' => 'userId', 'operator' => '=', 'value' => $userId],
                    ['field' => 'provider', 'operator' => '=', 'value' => self::PROVIDER_NAME],
                ],
                'limit' => 1,
            ]);

            $result = $store->create(self::TABLE_NAME, [
                'id' => Uuid::uuid4()->toString(),
                'userId' => $userId,
                'provider' => self::PROVIDER_NAME,
                'providerCustomerId' => $customerId,
                'providerPaymentMethodId' => (string) $pm['id'],
                'last4' => (string) $pm['last4'],
                'brand' => (string) $pm['brand'],
                'expMonth' => (int) $pm['expMonth'],
                'expYear' => (int) $pm['expYear'],
                'isDefault' => $existingForUser === [] ? 1 : 0,
            ]);
            if (! is_array($result['data'] ?? null)) {
                throw new RuntimeException('Failed to persist payment method');
            }

            return self::toPaymentMethod($result['data']);
        });
    }

    /** @return list<array<string,mixed>> */
    public function listPaymentMethods(string $userId): array
    {
        $rows = $this->database->getStore()->findMany(self::TABLE_NAME, [
            'where' => [['field' => 'userId', 'operator' => '=', 'value' => $userId]],
            'orderBy' => [
                ['field' => 'createdAt', 'direction' => 'desc'],
                ['field' => 'id', 'direction' => 'desc'],
            ],
        ]);

        return array_map(self::toPaymentMethod(...), $rows);
    }

    /** @return array<string,mixed>|null */
    public function getPaymentMethod(string $id, string $userId): ?array
    {
        $normalized = self::normalizeUuid($id);
        if ($normalized === null) {
            return null;
        }
        $row = $this->database->getStore()->findOne(self::TABLE_NAME, [
            ['field' => 'id', 'operator' => '=', 'value' => $normalized],
            ['field' => 'userId', 'operator' => '=', 'value' => $userId],
        ]);
        if ($row === null || $row['userId'] !== $userId) {
            return null;
        }

        return self::toPaymentMethod($row);
    }

    /** @return array<string,mixed>|null */
    public function setDefaultPaymentMethod(string $userId, string $id): ?array
    {
        return $this->withOwnerTransaction($userId, function () use ($userId, $id): ?array {
            $target = $this->getPaymentMethod($id, $userId);
            if ($target === null || $target['isDefault'] === true) {
                return $target;
            }
            $store = $this->database->getStore();
            $owner = ['field' => 'userId', 'operator' => '=', 'value' => $userId];
            $isPgsql = $this->database->hasPool() && $this->database->getPool()->getDriverName() === 'pgsql';
            $store->updateMany(
                self::TABLE_NAME,
                [$owner, ['field' => 'isDefault', 'operator' => '=', 'value' => $isPgsql ? true : 1]],
                ['isDefault' => $isPgsql ? false : 0],
            );
            $store->updateMany(
                self::TABLE_NAME,
                [$owner, ['field' => 'id', 'operator' => '=', 'value' => $target['id']]],
                ['isDefault' => $isPgsql ? true : 1],
            );

            return $this->getPaymentMethod($target['id'], $userId);
        });
    }

    public function deletePaymentMethod(string $id, string $userId): bool
    {
        return $this->withOwnerTransaction($userId, function () use ($id, $userId): bool {
            $row = $this->getPaymentMethod($id, $userId);
            if ($row === null) {
                return false;
            }
            $provider = $this->bonds->get('payments', (string) $row['provider']);
            if (is_object($provider) && is_callable([$provider, 'detachPaymentMethod'])) {
                try {
                    $detach = [$provider, 'detachPaymentMethod'];
                    $ok = $detach($row['providerPaymentMethodId']);
                    if (! $ok) {
                        $this->bonds->getLogger()->warn('The payment provider declined a stored card detach.');
                    }
                } catch (Throwable) {
                    $this->bonds->getLogger()->warn('The payment provider could not detach a stored card.');
                }
            }
            $this->database->getStore()->deleteById(self::TABLE_NAME, (string) $row['id']);

            return true;
        });
    }

    /**
     * Dispatch an HTTP request against the payment-method routes.
     *
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed,headers?:array<string,string>}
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

        if ($cleanPath === '/me/payment-methods/setup-intent' && $upper === 'POST') {
            return $this->handleCreateSetupIntent($session);
        }
        if ($cleanPath === '/me/payment-methods' && $upper === 'GET') {
            return $this->handleList($session);
        }
        if (preg_match('#^/me/payment-methods/([^/]+)/default$#', $cleanPath, $m) === 1 && $upper === 'PUT') {
            return $this->handleSetDefault($m[1], $session);
        }
        if (preg_match('#^/me/payment-methods/([^/]+)$#', $cleanPath, $m) === 1 && $upper === 'DELETE') {
            return $this->handleDelete($m[1], $session);
        }

        return $this->error(404, 'paymentMethod.error.notFound', 'Payment method not found');
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed,headers?:array<string,string>}
     */
    private function handleCreateSetupIntent(?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'paymentMethod.error.unauthorized', 'Unauthorized');
        }

        try {
            $intent = $this->createSetupIntent($userId);

            return [
                'status' => 201,
                'headers' => ['Cache-Control' => 'no-store'],
                'body' => $intent,
            ];
        } catch (Throwable $error) {
            return $this->respondTaggedError($error, 500, 'paymentMethod.error.setupIntentFailed', 'Failed to create setup intent');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleList(?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'paymentMethod.error.unauthorized', 'Unauthorized');
        }

        try {
            return ['status' => 200, 'body' => $this->listPaymentMethods($userId)];
        } catch (Throwable $error) {
            return $this->respondTaggedError($error, 500, 'paymentMethod.error.listFailed', 'Failed to list payment methods');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleSetDefault(string $id, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'paymentMethod.error.unauthorized', 'Unauthorized');
        }
        if ($id === '') {
            return $this->error(400, 'paymentMethod.error.idRequired', 'Payment method id is required');
        }

        try {
            $updated = $this->setDefaultPaymentMethod($userId, $id);
            if ($updated === null) {
                return $this->error(404, 'paymentMethod.error.notFound', 'Payment method not found');
            }

            return ['status' => 200, 'body' => $updated];
        } catch (Throwable $error) {
            return $this->respondTaggedError($error, 500, 'paymentMethod.error.setDefaultFailed', 'Failed to set default payment method');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleDelete(string $id, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'paymentMethod.error.unauthorized', 'Unauthorized');
        }
        if ($id === '') {
            return $this->error(400, 'paymentMethod.error.idRequired', 'Payment method id is required');
        }

        try {
            $ok = $this->deletePaymentMethod($id, $userId);
            if (! $ok) {
                return $this->error(404, 'paymentMethod.error.notFound', 'Payment method not found');
            }

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            return $this->respondTaggedError($error, 500, 'paymentMethod.error.deleteFailed', 'Failed to delete payment method');
        }
    }

    /** @return array<string,mixed>|null */
    private function findStoredCustomer(string $userId): ?array
    {
        return $this->database->getStore()->findOne(self::CUSTOMERS_TABLE, [
            ['field' => 'userId', 'operator' => '=', 'value' => $userId],
            ['field' => 'provider', 'operator' => '=', 'value' => self::PROVIDER_NAME],
        ]);
    }

    private function findExistingCustomerId(string $userId): ?string
    {
        $rows = $this->database->getStore()->findMany(self::TABLE_NAME, [
            'where' => [
                ['field' => 'userId', 'operator' => '=', 'value' => $userId],
                ['field' => 'provider', 'operator' => '=', 'value' => self::PROVIDER_NAME],
            ],
            'limit' => 1,
        ]);
        if (isset($rows[0]['providerCustomerId']) && is_string($rows[0]['providerCustomerId']) && $rows[0]['providerCustomerId'] !== '') {
            return $rows[0]['providerCustomerId'];
        }
        $records = $this->bonds->get('paymentRecords');
        if (is_object($records) && is_callable([$records, 'findByUserId'])) {
            $find = [$records, 'findByUserId'];
            /** @var array<string,mixed>|null $payment */
            $payment = $find($userId, self::PROVIDER_NAME);
            $data = is_array($payment['data'] ?? null) ? $payment['data'] : null;
            if (isset($data['customerId']) && is_string($data['customerId']) && $data['customerId'] !== '') {
                return $data['customerId'];
            }
        }

        return null;
    }

    private function getPaymentsProvider(): mixed
    {
        return $this->bonds->get('payments', self::PROVIDER_NAME);
    }

    /**
     * @template T
     *
     * @param  callable():T  $work
     * @return T
     */
    private function withOwnerTransaction(string $userId, callable $work): mixed
    {
        if (! $this->database->hasPool()) {
            return $work();
        }
        $pool = $this->database->getPool();

        return $pool->transaction(function () use ($pool, $userId, $work): mixed {
            if ($pool->getDriverName() === 'pgsql') {
                $this->database->query('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', ["payment-methods:{$userId}"]);
            } else {
                $this->database->query('UPDATE "payment_method_customers" SET "customerId" = "customerId" WHERE 1 = 0');
            }

            return $work();
        });
    }

    private static function normalizeUuid(string $id): ?string
    {
        $stripped = preg_replace('/^urn:uuid:|^uuid:/', '', $id) ?? $id;
        $stripped = trim($stripped, '{}');
        $digits = str_replace('-', '', $stripped);
        if (preg_match('/^[a-f\d]{32}$/i', $digits) !== 1) {
            return null;
        }
        $lower = strtolower($digits);

        return substr($lower, 0, 8).'-'.substr($lower, 8, 4).'-'.substr($lower, 12, 4).'-'.substr($lower, 16, 4).'-'.substr($lower, 20, 12);
    }

    /** @return array{status:int,body:array<string,mixed>} */
    private function respondTaggedError(Throwable $error, int $fallbackStatus, string $fallbackKey, string $fallbackMsg): array
    {
        if ($error instanceof PaymentMethodError) {
            $this->bonds->getLogger()->warn($error->getMessage(), ['errorKey' => $error->errorKey]);

            return [
                'status' => $error->statusCode,
                'body' => ['error' => $error->getMessage(), 'errorKey' => $error->errorKey],
            ];
        }
        $vars = get_object_vars($error);
        if (isset($vars['statusCode'], $vars['errorKey']) && is_int($vars['statusCode']) && is_string($vars['errorKey'])) {
            $msg = $error->getMessage() !== '' ? $error->getMessage() : $fallbackMsg;
            $this->bonds->getLogger()->warn($msg, ['errorKey' => $vars['errorKey']]);

            return [
                'status' => $vars['statusCode'],
                'body' => ['error' => $msg, 'errorKey' => $vars['errorKey']],
            ];
        }

        $this->bonds->getLogger()->error($fallbackMsg, ['error' => $error]);

        return $this->error($fallbackStatus, $fallbackKey, $fallbackMsg);
    }

    /** @param array<string,mixed>|null $session */
    private static function sessionUserId(?array $session): ?string
    {
        $id = $session['userId'] ?? null;

        return is_string($id) && $id !== '' ? $id : null;
    }

    /** @return array{status:int,body:array<string,mixed>} */
    private function error(int $status, string $errorKey, string $defaultValue): array
    {
        return [
            'status' => $status,
            'body' => [
                'error' => $this->i18n->t($errorKey, null, ['defaultValue' => $defaultValue]),
                'errorKey' => $errorKey,
            ],
        ];
    }
}
