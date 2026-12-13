<?php

declare(strict_types=1);

namespace Molecule\Resources;

use DateTimeImmutable;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\I18n;
use Throwable;

/**
 * Payment resource with subscription plan catalog and replay-guarded payment
 * record storage (`@molecule/api-resource-payment`).
 */
final class PaymentResource
{
    public const string TABLE_NAME = 'payments';

    private Database $database;

    private I18n $i18n;

    /** @var array<string,array<string,mixed>> */
    private array $plans;

    public function __construct(private readonly Bonds $bonds, ?I18n $i18n = null)
    {
        $this->database = new Database($bonds);
        $this->i18n = $i18n ?? new I18n($bonds);
        $this->plans = $this->defaultPlans();
    }

    /** @return list<string> */
    public static function schemaSql(string $driver = 'sqlite'): array
    {
        $now = $driver === 'pgsql' ? 'current_timestamp' : "(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))";
        $uuid = $driver === 'pgsql' ? 'uuid' : 'text';
        $ts = $driver === 'pgsql' ? 'timestamptz' : 'text';
        $json = $driver === 'pgsql' ? 'jsonb' : 'text';

        return [
            <<<SQL
            CREATE TABLE IF NOT EXISTS "payments" (
              "id" {$uuid} PRIMARY KEY NOT NULL,
              "createdAt" {$ts} DEFAULT {$now} NOT NULL,
              "updatedAt" {$ts} DEFAULT {$now} NOT NULL,
              "userId" {$uuid} NOT NULL,
              "transactionId" text,
              "productId" text NOT NULL,
              "platformKey" text NOT NULL DEFAULT '',
              "data" {$json},
              "receipt" text
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "payments_createdAt_index" ON "payments" ("createdAt")',
            'CREATE INDEX IF NOT EXISTS "payments_updatedAt_index" ON "payments" ("updatedAt")',
            'CREATE INDEX IF NOT EXISTS "payments_userId_index" ON "payments" ("userId")',
            'CREATE UNIQUE INDEX IF NOT EXISTS "payments_platformKey_transactionId_unique" ON "payments" ("platformKey", "transactionId")',
            'CREATE INDEX IF NOT EXISTS "payments_productId_index" ON "payments" ("productId")',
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

    /** @return array{name:string,tableName:string,schema:array<string,mixed>} */
    public static function resourceDefinition(): array
    {
        return [
            'name' => 'Payment',
            'tableName' => self::TABLE_NAME,
            'schema' => [
                'type' => 'object',
                'additionalProperties' => false,
                'properties' => [
                    'id' => ['type' => 'string'],
                    'createdAt' => ['type' => 'string'],
                    'updatedAt' => ['type' => 'string'],
                    'userId' => ['type' => 'string'],
                    'platformKey' => ['type' => 'string'],
                    'transactionId' => ['type' => 'string', 'nullable' => true],
                    'productId' => ['type' => 'string'],
                    'data' => ['type' => 'object', 'nullable' => true],
                    'receipt' => ['type' => 'string', 'nullable' => true],
                ],
                'required' => ['userId', 'platformKey', 'productId'],
            ],
        ];
    }

    public static function getPeriodTime(string $period): int
    {
        $now = new DateTimeImmutable('now', new DateTimeZone('UTC'));
        $nextYear = $now->modify('+1 year');
        $oneYearMs = ($nextYear->getTimestamp() - $now->getTimestamp()) * 1000;

        return match ($period) {
            'month' => (int) round($oneYearMs / 12),
            'year' => $oneYearMs,
            default => 0,
        };
    }

    /** @return array<string,mixed>|null */
    public function findPlan(string $planKey): ?array
    {
        return $this->plans[$planKey] ?? null;
    }

    /** @return array<string,mixed>|null */
    public function findPlanByProductId(string $productId): ?array
    {
        if ($productId === '') {
            return null;
        }
        foreach ($this->plans as $plan) {
            $platProduct = $plan['platformProductId'] ?? '';
            if (is_string($platProduct) && $platProduct !== '' && $platProduct === $productId) {
                return $plan;
            }
            $priceIds = $plan['platformPriceIds'] ?? [];
            if (is_array($priceIds) && in_array($productId, $priceIds, true)) {
                return $plan;
            }
        }

        return null;
    }

    /** @return array<string,mixed>|null */
    public function getDefaultPlan(): ?array
    {
        return $this->plans[''] ?? null;
    }

    /** @return list<array<string,mixed>> */
    public function getAllPlans(): array
    {
        return array_values($this->plans);
    }

    /** @param array<string,array<string,mixed>> $customPlans */
    public function registerPlans(array $customPlans): void
    {
        foreach ($customPlans as $key => $plan) {
            $alias = $plan['alias'] ?? '';
            $period = $plan['period'] ?? '';
            $caps = is_array($plan['capabilities'] ?? null) ? $plan['capabilities'] : [];
            $local = [
                'planKey' => (string) ($plan['planKey'] ?? $key),
                'platformKey' => (string) ($plan['platformKey'] ?? ''),
                'platformProductId' => (string) ($plan['platformProductId'] ?? ''),
                'alias' => in_array($alias, ['monthly', 'yearly'], true) ? $alias : '',
                'period' => in_array($period, ['month', 'year'], true) ? $period : '',
                'price' => (string) ($plan['price'] ?? ''),
                'title' => (string) ($plan['title'] ?? ''),
                'description' => (string) ($plan['description'] ?? ''),
                'capabilities' => ['premium' => ($caps['premium'] ?? false) === true],
            ];
            if (isset($plan['platformPriceIds']) && is_array($plan['platformPriceIds'])) {
                $local['platformPriceIds'] = array_values($plan['platformPriceIds']);
            }
            if (array_key_exists('autoRenews', $plan) && is_bool($plan['autoRenews'])) {
                $local['autoRenews'] = $plan['autoRenews'];
            }
            if (isset($plan['shortDescription']) && is_string($plan['shortDescription']) && $plan['shortDescription'] !== '') {
                $local['shortDescription'] = $plan['shortDescription'];
            }
            if (isset($plan['highlightedDescription']) && is_string($plan['highlightedDescription']) && $plan['highlightedDescription'] !== '') {
                $local['highlightedDescription'] = $plan['highlightedDescription'];
            }
            $this->plans[$key] = $local;
        }
    }

    /**
     * Persist a server-verified payment record. Throws PaymentRecordConflictError
     * when (platformKey, transactionId) already exists.
     *
     * @param  array{userId:string,platformKey:string,transactionId?:?string,productId:string,data?:array<string,mixed>|null,receipt?:?string}  $record
     */
    public function store(array $record): void
    {
        $userId = $record['userId'];
        $platformKey = $record['platformKey'];
        $transactionId = $record['transactionId'] ?? null;
        $productId = $record['productId'];
        $data = $record['data'] ?? [];
        $receipt = $record['receipt'] ?? null;

        try {
            $now = self::isoNow();
            $this->database->getStore()->create(self::TABLE_NAME, [
                'userId' => $userId,
                'platformKey' => $platformKey,
                'transactionId' => $transactionId,
                'productId' => $productId,
                'data' => json_encode($data === [] ? (object) [] : $data, JSON_THROW_ON_ERROR),
                'receipt' => $receipt,
                'createdAt' => $now,
                'updatedAt' => $now,
            ]);
            $this->trackSafely('payment.record_stored', $userId, [
                'platformKey' => $platformKey,
                'productId' => $productId,
            ]);
        } catch (Throwable $error) {
            if (self::isUniqueConstraintViolation($error)) {
                $this->trackSafely('payment.record_store_conflict', $userId, [
                    'platformKey' => $platformKey,
                    'productId' => $productId,
                ]);
                throw new PaymentRecordConflictError($platformKey, (string) $transactionId, $error);
            }
            $this->bonds->getLogger()->error('Failed to store payment record:', ['type' => $error::class]);
            $this->trackSafely('payment.record_store_failed', $userId, [
                'platformKey' => $platformKey,
                'productId' => $productId,
            ]);
            throw $error;
        }
    }

    /** @return array<string,mixed>|null */
    public function findByTransaction(string $platformKey, string $transactionId): ?array
    {
        try {
            $row = $this->database->getStore()->findOne(self::TABLE_NAME, [
                ['field' => 'transactionId', 'operator' => '=', 'value' => $transactionId],
                ['field' => 'platformKey', 'operator' => '=', 'value' => $platformKey],
            ]);

            return $row !== null ? self::normalizeRow($row) : null;
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to find payment by transaction:', ['error' => $error]);

            return null;
        }
    }

    /** @return array{userId:string}|null */
    public function findByCustomerData(string $platformKey, string $key, string $value): ?array
    {
        try {
            $driver = $this->database->getPool()->getDriverName();
            if ($driver === 'pgsql') {
                $sql = 'SELECT "userId" FROM "payments" WHERE "platformKey" = ? AND "data"->>CAST(? AS text) = ? ORDER BY "updatedAt" DESC LIMIT 1';
                $result = $this->database->query($sql, [$platformKey, $key, $value]);
            } else {
                $sql = 'SELECT "userId" FROM "payments" WHERE "platformKey" = ? AND "data" ->> ? = ? ORDER BY "updatedAt" DESC LIMIT 1';
                $result = $this->database->query($sql, [$platformKey, $key, $value]);
            }
            $first = $result['rows'][0] ?? null;
            if (! is_array($first) || ! isset($first['userId'])) {
                return null;
            }

            return ['userId' => (string) $first['userId']];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to find payment by customer data:', ['error' => $error]);

            return null;
        }
    }

    /** @return array<string,mixed>|null */
    public function findByUserId(string $userId, string $platformKey): ?array
    {
        try {
            $results = $this->database->getStore()->findMany(self::TABLE_NAME, [
                'where' => [
                    ['field' => 'userId', 'operator' => '=', 'value' => $userId],
                    ['field' => 'platformKey', 'operator' => '=', 'value' => $platformKey],
                ],
                'orderBy' => [['field' => 'updatedAt', 'direction' => 'desc']],
                'limit' => 1,
            ]);

            return isset($results[0]) ? self::normalizeRow($results[0]) : null;
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to find payment by userId:', ['error' => $error]);

            return null;
        }
    }

    public function deleteByUserId(string $userId): void
    {
        try {
            $this->database->getStore()->deleteMany(self::TABLE_NAME, [
                ['field' => 'userId', 'operator' => '=', 'value' => $userId],
            ]);
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to delete payment records:', ['error' => $error]);
        }
    }

    /** @return array<string,array<string,mixed>> */
    private function defaultPlans(): array
    {
        $isProd = getenv('NODE_ENV') === 'production';
        $stripePlaceholder = $isProd ? 'price_prod_id' : 'price_test_id';
        $monthlyTitle = $this->i18n->t('payment.plan.monthly.title', null, ['defaultValue' => 'Monthly']);
        $yearlyTitle = $this->i18n->t('payment.plan.yearly.title', null, ['defaultValue' => 'Yearly']);
        $premiumDesc = $this->i18n->t('payment.plan.premium.description', null, ['defaultValue' => 'Premium features and unlimited usage.']);
        $yearlyHighlight = $this->i18n->t('payment.plan.yearly.highlightedDescription', null, ['defaultValue' => 'Get one month free, every year.']);

        return [
            '' => [
                'planKey' => '',
                'platformKey' => '',
                'platformProductId' => '',
                'alias' => '',
                'period' => '',
                'price' => '',
                'title' => $this->i18n->t('payment.plan.free.title', null, ['defaultValue' => 'Free']),
                'titleKey' => 'payment.plan.free.title',
                'description' => $this->i18n->t('payment.plan.free.description', null, [
                    'defaultValue' => 'Certain features are limited. Upgrade your plan to unlock premium features.',
                ]),
                'descriptionKey' => 'payment.plan.free.description',
                'shortDescription' => $this->i18n->t('payment.plan.free.shortDescription', null, [
                    'defaultValue' => 'Limited features and usage.',
                ]),
                'shortDescriptionKey' => 'payment.plan.free.shortDescription',
                'capabilities' => ['premium' => false],
            ],
            'stripeMonthly' => [
                'planKey' => 'stripeMonthly',
                'platformKey' => 'stripe',
                'platformProductId' => $stripePlaceholder,
                'alias' => 'monthly',
                'period' => 'month',
                'price' => '$5',
                'autoRenews' => true,
                'title' => $monthlyTitle,
                'titleKey' => 'payment.plan.monthly.title',
                'description' => $premiumDesc,
                'descriptionKey' => 'payment.plan.premium.description',
                'capabilities' => ['premium' => true],
            ],
            'stripeYearly' => [
                'planKey' => 'stripeYearly',
                'platformKey' => 'stripe',
                'platformProductId' => $stripePlaceholder,
                'alias' => 'yearly',
                'period' => 'year',
                'price' => '$55',
                'autoRenews' => true,
                'title' => $yearlyTitle,
                'titleKey' => 'payment.plan.yearly.title',
                'description' => $premiumDesc,
                'descriptionKey' => 'payment.plan.premium.description',
                'highlightedDescription' => $yearlyHighlight,
                'highlightedDescriptionKey' => 'payment.plan.yearly.highlightedDescription',
                'capabilities' => ['premium' => true],
            ],
            'appleMonthly' => [
                'planKey' => 'appleMonthly',
                'platformKey' => 'apple',
                'platformProductId' => 'molecule_monthly_early_adopter',
                'alias' => 'monthly',
                'period' => 'month',
                'price' => '$5.99',
                'autoRenews' => true,
                'title' => $monthlyTitle,
                'titleKey' => 'payment.plan.monthly.title',
                'description' => $premiumDesc,
                'descriptionKey' => 'payment.plan.premium.description',
                'capabilities' => ['premium' => true],
            ],
            'appleYearly' => [
                'planKey' => 'appleYearly',
                'platformKey' => 'apple',
                'platformProductId' => 'molecule_yearly_early_adopter',
                'alias' => 'yearly',
                'period' => 'year',
                'price' => '$64.99',
                'autoRenews' => true,
                'title' => $yearlyTitle,
                'titleKey' => 'payment.plan.yearly.title',
                'description' => $premiumDesc,
                'descriptionKey' => 'payment.plan.premium.description',
                'highlightedDescription' => $yearlyHighlight,
                'highlightedDescriptionKey' => 'payment.plan.yearly.highlightedDescription',
                'capabilities' => ['premium' => true],
            ],
            'googleMonthly' => [
                'planKey' => 'googleMonthly',
                'platformKey' => 'google',
                'platformProductId' => 'monthly_early_adopter',
                'alias' => 'monthly',
                'period' => 'month',
                'price' => '$5.99',
                'autoRenews' => true,
                'title' => $monthlyTitle,
                'titleKey' => 'payment.plan.monthly.title',
                'description' => $premiumDesc,
                'descriptionKey' => 'payment.plan.premium.description',
                'capabilities' => ['premium' => true],
            ],
            'googleYearly' => [
                'planKey' => 'googleYearly',
                'platformKey' => 'google',
                'platformProductId' => 'yearly_early_adopter',
                'alias' => 'yearly',
                'period' => 'year',
                'price' => '$64.99',
                'autoRenews' => true,
                'title' => $yearlyTitle,
                'titleKey' => 'payment.plan.yearly.title',
                'description' => $premiumDesc,
                'descriptionKey' => 'payment.plan.premium.description',
                'highlightedDescription' => $yearlyHighlight,
                'highlightedDescriptionKey' => 'payment.plan.yearly.highlightedDescription',
                'capabilities' => ['premium' => true],
            ],
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeRow(array $row): array
    {
        if (isset($row['data']) && is_string($row['data'])) {
            try {
                $decoded = json_decode($row['data'], true, flags: JSON_THROW_ON_ERROR);
                if (is_array($decoded)) {
                    $row['data'] = $decoded;
                }
            } catch (Throwable) {
                // Keep raw value if invalid JSON
            }
        }

        return $row;
    }

    private static function isUniqueConstraintViolation(Throwable $error): bool
    {
        $code = (string) $error->getCode();
        if (in_array($code, ['23505', '23000', 'ER_DUP_ENTRY', 'SQLITE_CONSTRAINT_UNIQUE', 'SQLITE_CONSTRAINT_PRIMARYKEY'], true)) {
            if ($code === '23000') {
                return preg_match('/unique|duplicate/i', $error->getMessage()) === 1;
            }

            return true;
        }

        return preg_match('/duplicate key|unique constraint/i', $error->getMessage()) === 1;
    }

    /** @param array<string,mixed> $properties */
    private function trackSafely(string $name, string $userId, array $properties): void
    {
        try {
            $this->bonds->getAnalytics()->track([
                'name' => $name,
                'userId' => $userId,
                'properties' => $properties,
            ]);
        } catch (Throwable $error) {
            $this->bonds->getLogger()->debug("{$name} analytics track failed", [
                'error' => $error,
                'userId' => $userId,
            ]);
        }
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
