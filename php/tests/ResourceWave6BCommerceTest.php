<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Database\SQLiteConnection;
use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use Molecule\Core\Database;
use Molecule\Providers\SqliteStore;
use Molecule\Resources\OrderResource;
use Molecule\Resources\PaymentMethodError;
use Molecule\Resources\PaymentMethodResource;
use Molecule\Resources\PaymentRecordConflictError;
use Molecule\Resources\PaymentResource;
use Molecule\Resources\ReviewResource;
use Molecule\Resources\RoomTypeResource;
use Molecule\Resources\SubscriberResource;
use PDO;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class ResourceWave6BCommerceTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(string $kind): array
    {
        if (! is_dir(__DIR__.'/../integration/published/node_modules')) {
            self::markTestSkipped('Requires published SQLite contracts');
        }
        $node = new Process(
            ['node', __DIR__.'/../integration/published/resource-wave6b-commerce.mjs', $kind],
            null,
            ['LOG_LEVEL' => 'silent'],
        );

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    /** @return array{0:Bonds,1:SQLiteConnection} */
    private function makeEnv(): array
    {
        $bonds = new Bonds;
        $bonds->bond('logger', new class implements LogWriter
        {
            public function trace(mixed ...$args): void {}

            public function debug(mixed ...$args): void {}

            public function info(mixed ...$args): void {}

            public function warn(mixed ...$args): void {}

            public function error(mixed ...$args): void {}
        });
        $pool = new SQLiteConnection(new PDO('sqlite::memory:'), ':memory:', '', ['driver' => 'sqlite']);
        $db = new Database($bonds);
        $db->setPool($pool);
        $db->setStore(new SqliteStore($pool));

        return [$bonds, $pool];
    }

    /**
     * Strip dynamic UUIDs/timestamps/tokens for structural parity comparisons.
     *
     * @param  list<string>  $dynamicKeys
     */
    private static function scrub(mixed $value, array $dynamicKeys = ['id', 'orderId', 'createdAt', 'updatedAt', 'refundedAt', 'confirmedAt', 'unsubscribedAt', 'confirmToken', 'unsubscribeToken']): mixed
    {
        if (! is_array($value)) {
            return $value;
        }
        $out = [];
        foreach ($value as $k => $v) {
            if (is_string($k) && in_array($k, $dynamicKeys, true) && is_string($v) && $v !== '') {
                $out[$k] = '<dyn>';
            } else {
                $out[$k] = self::scrub($v, $dynamicKeys);
            }
        }

        return $out;
    }

    public function test_resource_order(): void
    {
        $ref = $this->reference('order');
        [$bonds, $pool] = $this->makeEnv();
        $res = new OrderResource($bonds);
        $res->createTables();

        $buyerA = '11111111-1111-4111-8111-111111111111';
        $buyerB = '22222222-2222-4222-8222-222222222222';
        $merchant = '33333333-3333-4333-8333-333333333333';

        $unauth = $res->handle('POST', '/orders', []);
        $emptyItems = $res->handle('POST', '/orders', ['items' => []], [], ['userId' => $buyerA]);
        $badItem = $res->handle('POST', '/orders', [
            'items' => [['productId' => 'p1', 'name' => 'X', 'price' => -5, 'quantity' => 1]],
        ], [], ['userId' => $buyerA]);
        $badAmounts = $res->handle('POST', '/orders', [
            'items' => [['productId' => 'p1', 'name' => 'X', 'price' => 10, 'quantity' => 1]],
            'discount' => -1,
        ], [], ['userId' => $buyerA]);

        $created = $res->handle('POST', '/orders', [
            'items' => [
                ['productId' => 'p-1', 'name' => 'Widget', 'price' => 12.5, 'quantity' => 2, 'variantId' => 'v-1'],
                ['productId' => 'p-2', 'name' => 'Gadget', 'price' => 5, 'quantity' => 3],
            ],
            'discount' => 2,
            'tax' => 3.5,
            'shipping' => 4,
            'shippingAddress' => ['line1' => '1 Main', 'city' => 'NYC', 'postalCode' => '10001', 'country' => 'US'],
            'notes' => 'Leave at door',
        ], [], ['userId' => $buyerA]);
        $orderId = (string) $created['body']['id'];

        $listA = $res->handle('GET', '/orders', [], ['page' => '1', 'limit' => '10'], ['userId' => $buyerA]);
        $listB = $res->handle('GET', '/orders', [], [], ['userId' => $buyerB]);
        $readA = $res->handle('GET', "/orders/{$orderId}", [], [], ['userId' => $buyerA]);
        $readB = $res->handle('GET', "/orders/{$orderId}", [], [], ['userId' => $buyerB]);
        $readMissing = $res->handle('GET', '/orders/99999999-9999-4999-8999-999999999999', [], [], ['userId' => $buyerA]);

        $invalidStatus = $res->handle('PUT', "/orders/{$orderId}/status", ['status' => 'bogus'], [], ['userId' => $buyerA]);
        $buyerConfirmDenied = $res->handle('PUT', "/orders/{$orderId}/status", ['status' => 'confirmed'], [], ['userId' => $buyerA]);
        $otherCancelDenied = $res->handle('POST', "/orders/{$orderId}/cancel", ['reason' => 'nope'], [], ['userId' => $buyerB]);

        $pending2 = $res->handle('POST', '/orders', [
            'items' => [['productId' => 'p-3', 'name' => 'Cable', 'price' => 9.99, 'quantity' => 1]],
        ], [], ['userId' => $buyerA]);
        $pending2Id = (string) $pending2['body']['id'];
        $buyerCancel = $res->handle('POST', "/orders/{$pending2Id}/cancel", ['reason' => 'Changed mind'], [], ['userId' => $buyerA]);
        $cancelTwice = $res->handle('POST', "/orders/{$pending2Id}/cancel", [], [], ['userId' => $buyerA]);

        $res->setMerchantAuthorizer(static fn (array $row, string $uid): bool => $uid === $merchant);
        $illegalJump = $res->handle('PUT', "/orders/{$orderId}/status", ['status' => 'shipped'], [], ['userId' => $merchant]);
        $confirmed = $res->handle('PUT', "/orders/{$orderId}/status", ['status' => 'confirmed', 'metadata' => ['by' => 'ops']], [], ['userId' => $merchant]);
        $buyerCancelConfirmedDenied = $res->handle('POST', "/orders/{$orderId}/cancel", [], [], ['userId' => $buyerA]);
        $processing = $res->handle('PUT', "/orders/{$orderId}/status", ['status' => 'processing'], [], ['userId' => $merchant]);
        $shipped = $res->handle('PUT', "/orders/{$orderId}/status", ['status' => 'shipped', 'metadata' => ['carrier' => 'UPS']], [], ['userId' => $merchant]);
        $refundShippedConflict = $res->handle('POST', "/orders/{$orderId}/refund", ['amount' => 10], [], ['userId' => $merchant]);
        $delivered = $res->handle('PUT', "/orders/{$orderId}/status", ['status' => 'delivered'], [], ['userId' => $merchant]);
        $refundBadAmount = $res->handle('POST', "/orders/{$orderId}/refund", ['amount' => 999], [], ['userId' => $merchant]);
        $refunded = $res->handle('POST', "/orders/{$orderId}/refund", ['amount' => 10, 'reason' => 'Damaged'], [], ['userId' => $merchant]);
        $history = $res->handle('GET', "/orders/{$orderId}/history", [], [], ['userId' => $buyerA]);

        // Server-side catalog re-pricing
        $pool->statement('CREATE TABLE products (id TEXT PRIMARY KEY, price NUMERIC(12,2), deletedAt TEXT)');
        $pool->statement('CREATE TABLE product_variants (id TEXT PRIMARY KEY, productId TEXT, price NUMERIC(12,2))');
        $pool->statement("INSERT INTO products (id, price, deletedAt) VALUES ('cat-1', 25.00, NULL), ('cat-del', 10.00, '2026-01-01T00:00:00Z')");
        $pool->statement("INSERT INTO product_variants (id, productId, price) VALUES ('var-1', 'cat-1', 30.50)");

        $repriced = $res->handle('POST', '/orders', [
            'items' => [
                ['productId' => 'cat-1', 'name' => 'Shirt', 'price' => 0.01, 'quantity' => 2],
                ['productId' => 'cat-1', 'variantId' => 'var-1', 'name' => 'Shirt XL', 'price' => 0.01, 'quantity' => 1],
            ],
        ], [], ['userId' => $buyerA]);
        $deletedCatalogProduct = $res->handle('POST', '/orders', [
            'items' => [['productId' => 'cat-del', 'name' => 'Gone', 'price' => 10, 'quantity' => 1]],
        ], [], ['userId' => $buyerA]);

        $actual = [
            'unauth' => $unauth,
            'emptyItems' => $emptyItems,
            'badItem' => $badItem,
            'badAmounts' => $badAmounts,
            'created' => $created,
            'listA' => $listA,
            'listB' => $listB,
            'readA' => $readA,
            'readB' => $readB,
            'readMissing' => $readMissing,
            'invalidStatus' => $invalidStatus,
            'buyerConfirmDenied' => $buyerConfirmDenied,
            'otherCancelDenied' => $otherCancelDenied,
            'buyerCancel' => $buyerCancel,
            'cancelTwice' => $cancelTwice,
            'illegalJump' => $illegalJump,
            'confirmed' => $confirmed,
            'buyerCancelConfirmedDenied' => $buyerCancelConfirmedDenied,
            'processing' => $processing,
            'shipped' => $shipped,
            'refundShippedConflict' => $refundShippedConflict,
            'delivered' => $delivered,
            'refundBadAmount' => $refundBadAmount,
            'refunded' => $refunded,
            'history' => $history,
            'repriced' => $repriced,
            'deletedCatalogProduct' => $deletedCatalogProduct,
        ];

        foreach ($actual as $key => $val) {
            $expected = ['status' => $ref[$key]['status'], 'body' => $ref[$key]['body']];
            self::assertSame(self::scrub($expected), self::scrub($val), "Order parity mismatch at {$key}");
        }
    }

    public function test_resource_payment(): void
    {
        $ref = $this->reference('payment');
        [$bonds] = $this->makeEnv();
        $res = new PaymentResource($bonds);
        $res->createTables();

        $userA = '11111111-1111-4111-8111-111111111111';
        $userB = '22222222-2222-4222-8222-222222222222';

        self::assertSame($ref['defaultPlan'], $res->getDefaultPlan());
        self::assertSame($ref['stripeMonthly'], $res->findPlan('stripeMonthly'));
        self::assertSame($ref['missingPlan'], $res->findPlan('nope'));
        self::assertSame($ref['periodZero'], PaymentResource::getPeriodTime(''));
        self::assertSame($ref['periodMonthPositive'], PaymentResource::getPeriodTime('month') > 25 * 86400 * 1000);
        self::assertSame($ref['periodYearPositive'], PaymentResource::getPeriodTime('year') >= 365 * 86400 * 1000);
        self::assertSame($ref['resourceName'], PaymentResource::resourceDefinition()['name']);
        self::assertSame($ref['tableName'], PaymentResource::resourceDefinition()['tableName']);

        $res->registerPlans([
            'proMonthly' => [
                'planKey' => 'proMonthly',
                'platformKey' => 'stripe',
                'platformProductId' => 'prod_pro',
                'platformPriceIds' => ['price_pro_m', 'price_pro_legacy'],
                'alias' => 'monthly',
                'period' => 'month',
                'price' => '$19',
                'autoRenews' => true,
                'title' => 'Pro Monthly',
                'description' => 'Pro tier',
                'capabilities' => ['premium' => true],
            ],
            'customWeird' => [
                'planKey' => 'customWeird',
                'platformKey' => 'stripe',
                'platformProductId' => 'prod_weird',
                'alias' => 'weekly',
                'period' => 'week',
                'price' => '$3',
                'title' => 'Weird',
                'description' => 'Narrowed',
                'capabilities' => ['premium' => false],
            ],
        ]);
        self::assertSame($ref['foundByProduct'], $res->findPlanByProductId('prod_pro'));
        self::assertSame($ref['foundByPrice'], $res->findPlanByProductId('price_pro_legacy'));
        self::assertSame($ref['foundEmpty'], $res->findPlanByProductId(''));
        self::assertSame($ref['narrowedPlan'], $res->findPlan('customWeird'));

        $res->store([
            'userId' => $userA,
            'platformKey' => 'stripe',
            'transactionId' => 'tx_100',
            'productId' => 'prod_pro',
            'data' => ['customerId' => 'cus_abc', 'plan' => 'pro'],
            'receipt' => 'rcpt_1',
        ]);

        $conflictCaught = null;
        try {
            $res->store([
                'userId' => $userB,
                'platformKey' => 'stripe',
                'transactionId' => 'tx_100',
                'productId' => 'prod_pro',
                'data' => ['customerId' => 'cus_xyz'],
            ]);
        } catch (PaymentRecordConflictError $err) {
            $conflictCaught = [
                'isConflict' => true,
                'name' => 'PaymentRecordConflictError',
                'platformKey' => $err->platformKey,
                'transactionId' => $err->transactionId,
                'message' => $err->getMessage(),
            ];
        }
        self::assertSame($ref['conflictCaught'], $conflictCaught);

        self::assertSame(self::scrub($ref['byTx']), self::scrub($res->findByTransaction('stripe', 'tx_100')));
        self::assertSame($ref['byTxMissing'], $res->findByTransaction('stripe', 'tx_missing'));
        self::assertSame(self::scrub($ref['byUser']), self::scrub($res->findByUserId($userA, 'stripe')));
        self::assertSame($ref['byCustomer'], $res->findByCustomerData('stripe', 'customerId', 'cus_abc'));

        $res->deleteByUserId($userA);
        self::assertSame($ref['afterDelete'], $res->findByUserId($userA, 'stripe'));
    }

    public function test_resource_payment_method(): void
    {
        $ref = $this->reference('payment-method');
        [$bonds] = $this->makeEnv();
        $res = new PaymentMethodResource($bonds);
        $res->createTables();

        $userA = '11111111-1111-4111-8111-111111111111';
        $userB = '22222222-2222-4222-8222-222222222222';

        $unauth = $res->handle('GET', '/me/payment-methods');
        $noProvider = $res->handle('POST', '/me/payment-methods/setup-intent', [], [], ['userId' => $userA]);

        self::assertSame(['status' => $ref['unauth']['status'], 'body' => $ref['unauth']['body']], $unauth);
        self::assertSame(['status' => $ref['noProvider']['status'], 'body' => $ref['noProvider']['body']], $noProvider);

        $detached = [];
        $pms = [
            'pm_1' => ['id' => 'pm_1', 'customerId' => 'cus_a1', 'brand' => 'visa', 'last4' => '4242', 'expMonth' => 12, 'expYear' => 2029],
            'pm_2' => ['id' => 'pm_2', 'customerId' => 'cus_a1', 'brand' => 'mastercard', 'last4' => '5555', 'expMonth' => 6, 'expYear' => 2030],
            'pm_other' => ['id' => 'pm_other', 'customerId' => 'cus_b1', 'brand' => 'amex', 'last4' => '0005', 'expMonth' => 1, 'expYear' => 2028],
        ];
        $bonds->bond('payments', 'stripe', new class($userA, $pms, $detached)
        {
            /**
             * @param  array<string,array<string,mixed>>  $pms
             * @param  list<string>  $detached
             */
            public function __construct(
                private readonly string $userA,
                private readonly array $pms,
                private array &$detached,
            ) {}

            /**
             * @param  array<string,mixed>  $opts
             * @return array{id:string,clientSecret:string,customerId:string}
             */
            public function createSetupIntent(array $opts): array
            {
                $meta = is_array($opts['metadata'] ?? null) ? $opts['metadata'] : [];
                $cid = is_string($opts['customerId'] ?? null) && $opts['customerId'] !== ''
                    ? $opts['customerId']
                    : (($meta['userId'] ?? '') === $this->userA ? 'cus_a1' : 'cus_b1');

                return ['id' => "seti_{$cid}", 'clientSecret' => "secret_{$cid}", 'customerId' => $cid];
            }

            /** @return array<string,mixed>|null */
            public function getPaymentMethod(string $pmId): ?array
            {
                return $this->pms[$pmId] ?? null;
            }

            public function detachPaymentMethod(string $pmId): bool
            {
                $this->detached[] = $pmId;

                return true;
            }
        });

        $setup1 = $res->handle('POST', '/me/payment-methods/setup-intent', [], [], ['userId' => $userA]);
        $setup2 = $res->handle('POST', '/me/payment-methods/setup-intent', [], [], ['userId' => $userA]);
        self::assertSame($ref['setupIntent1']['status'], $setup1['status']);
        self::assertSame($ref['setupIntent1']['headers'], $setup1['headers'] ?? []);
        self::assertSame($ref['setupIntent1']['body'], $setup1['body']);
        self::assertSame($ref['setupIntent2']['body'], $setup2['body']);

        $pm1 = $res->attachPaymentMethod($userA, 'pm_1');
        $pm1Idem = $res->attachPaymentMethod($userA, 'pm_1');
        $pm2 = $res->attachPaymentMethod($userA, 'pm_2');
        self::assertSame(self::scrub($ref['pm1']), self::scrub($pm1));
        self::assertSame($pm1, $pm1Idem);
        self::assertSame(self::scrub($ref['pm2']), self::scrub($pm2));

        $wrongOwnerErr = null;
        try {
            $res->attachPaymentMethod($userA, 'pm_other');
        } catch (PaymentMethodError $err) {
            $wrongOwnerErr = ['statusCode' => $err->statusCode, 'errorKey' => $err->errorKey];
        }
        self::assertSame($ref['wrongOwnerErr'], $wrongOwnerErr);

        $listBefore = $res->handle('GET', '/me/payment-methods', [], [], ['userId' => $userA]);
        self::assertCount(count($ref['listBeforeDefault']['body']), $listBefore['body']);

        $promote = $res->handle('PUT', "/me/payment-methods/{$pm2['id']}/default", [], [], ['userId' => $userA]);
        self::assertSame($ref['promote']['status'], $promote['status']);
        self::assertSame(self::scrub($ref['promote']['body']), self::scrub($promote['body']));

        $listAfter = $res->handle('GET', '/me/payment-methods', [], [], ['userId' => $userA]);
        $byPm = [];
        foreach ($listAfter['body'] as $item) {
            $byPm[$item['providerPaymentMethodId']] = $item['isDefault'];
        }
        self::assertSame(['pm_1' => false, 'pm_2' => true], ['pm_1' => $byPm['pm_1'], 'pm_2' => $byPm['pm_2']]);

        $crossDefault = $res->handle('PUT', "/me/payment-methods/{$pm2['id']}/default", [], [], ['userId' => $userB]);
        self::assertSame(['status' => $ref['crossUserDefault']['status'], 'body' => $ref['crossUserDefault']['body']], $crossDefault);

        $badUuid = $res->handle('PUT', '/me/payment-methods/not-a-uuid/default', [], [], ['userId' => $userA]);
        self::assertSame(['status' => $ref['badUuidDefault']['status'], 'body' => $ref['badUuidDefault']['body']], $badUuid);

        $crossDel = $res->handle('DELETE', "/me/payment-methods/{$pm1['id']}", [], [], ['userId' => $userB]);
        self::assertSame(['status' => $ref['crossUserDelete']['status'], 'body' => $ref['crossUserDelete']['body']], $crossDel);

        $delOk = $res->handle('DELETE', "/me/payment-methods/{$pm1['id']}", [], [], ['userId' => $userA]);
        self::assertSame($ref['deleteOk']['status'], $delOk['status']);
        self::assertSame($ref['detached'], $detached);

        $listAfterDel = $res->handle('GET', '/me/payment-methods', [], [], ['userId' => $userA]);
        self::assertSame(self::scrub($ref['listAfterDelete']['body']), self::scrub($listAfterDel['body']));
    }

    public function test_resource_review(): void
    {
        $ref = $this->reference('review');
        [$bonds] = $this->makeEnv();
        $res = new ReviewResource($bonds);
        $res->createTables();

        $userA = '11111111-1111-4111-8111-111111111111';
        $userB = '22222222-2222-4222-8222-222222222222';

        $emptyRating = $res->handle('GET', '/product/prod-1/reviews/rating');
        $unauth = $res->handle('POST', '/product/prod-1/reviews', ['rating' => 5, 'title' => 'Great', 'body' => 'Loved it']);
        $badRating = $res->handle('POST', '/product/prod-1/reviews', ['rating' => 6, 'title' => 'Too high', 'body' => 'Bad'], [], ['userId' => $userA]);
        $floatRating = $res->handle('POST', '/product/prod-1/reviews', ['rating' => 3.5, 'title' => 'Half', 'body' => 'Bad'], [], ['userId' => $userA]);
        $emptyTitle = $res->handle('POST', '/product/prod-1/reviews', ['rating' => 4, 'title' => '', 'body' => 'Text'], [], ['userId' => $userA]);

        self::assertSame($ref['emptyRating']['body'], $emptyRating['body']);
        self::assertSame(['status' => $ref['unauth']['status'], 'body' => $ref['unauth']['body']], $unauth);
        foreach (['badRating' => $badRating, 'floatRating' => $floatRating, 'emptyTitle' => $emptyTitle] as $k => $actual) {
            self::assertSame($ref[$k]['status'], $actual['status'], $k);
            self::assertSame($ref[$k]['body']['errorKey'], $actual['body']['errorKey'], $k);
        }

        $r1 = $res->handle('POST', '/product/prod-1/reviews', ['rating' => 5, 'title' => 'Amazing', 'body' => 'Works great'], [], ['userId' => $userA]);
        $dupCreate = $res->handle('POST', '/product/prod-1/reviews', ['rating' => 4, 'title' => 'Second', 'body' => 'Duplicate'], [], ['userId' => $userA]);
        $r2 = $res->handle('POST', '/product/prod-1/reviews', ['rating' => 2, 'title' => 'Meh', 'body' => 'Not great'], [], ['userId' => $userB]);

        $r1Id = (string) $r1['body']['id'];
        $ratingTwo = $res->handle('GET', '/product/prod-1/reviews/rating');
        $listByRatingAsc = $res->handle('GET', '/product/prod-1/reviews', [], ['sortBy' => 'rating', 'sortDirection' => 'asc', 'limit' => '10', 'offset' => '0']);
        $readR1 = $res->handle('GET', "/reviews/{$r1Id}");
        $readMissing = $res->handle('GET', '/reviews/00000000-0000-4000-8000-000000000000');

        $otherUpdateDenied = $res->handle('PUT', "/reviews/{$r1Id}", ['rating' => 1], [], ['userId' => $userB]);
        $ownerUpdate = $res->handle('PUT', "/reviews/{$r1Id}", ['rating' => 4, 'title' => 'Very good'], [], ['userId' => $userA]);
        $ratingAfterUpdate = $res->handle('GET', '/product/prod-1/reviews/rating');

        $helpful1 = $res->handle('POST', "/reviews/{$r1Id}/helpful", [], [], ['userId' => $userB]);
        $helpfulDup = $res->handle('POST', "/reviews/{$r1Id}/helpful", [], [], ['userId' => $userB]);
        $helpful2 = $res->handle('POST', "/reviews/{$r1Id}/helpful", [], [], ['userId' => $userA]);
        $afterHelpful = $res->handle('GET', "/reviews/{$r1Id}");

        $otherDeleteDenied = $res->handle('DELETE', "/reviews/{$r1Id}", [], [], ['userId' => $userB]);
        $ownerDelete = $res->handle('DELETE', "/reviews/{$r1Id}", [], [], ['userId' => $userA]);
        $ratingAfterDelete = $res->handle('GET', '/product/prod-1/reviews/rating');

        $checks = [
            'r1' => $r1,
            'dupCreate' => $dupCreate,
            'r2' => $r2,
            'ratingTwo' => $ratingTwo,
            'listByRatingAsc' => $listByRatingAsc,
            'readR1' => $readR1,
            'readMissing' => $readMissing,
            'otherUpdateDenied' => $otherUpdateDenied,
            'ownerUpdate' => $ownerUpdate,
            'ratingAfterUpdate' => $ratingAfterUpdate,
            'helpful1' => $helpful1,
            'helpfulDup' => $helpfulDup,
            'helpful2' => $helpful2,
            'afterHelpful' => $afterHelpful,
            'otherDeleteDenied' => $otherDeleteDenied,
            'ownerDelete' => $ownerDelete,
            'ratingAfterDelete' => $ratingAfterDelete,
        ];
        foreach ($checks as $key => $val) {
            $expected = ['status' => $ref[$key]['status'], 'body' => $ref[$key]['body']];
            self::assertSame(self::scrub($expected), self::scrub($val), "Review parity mismatch at {$key}");
        }
    }

    public function test_resource_room_type(): void
    {
        $ref = $this->reference('room-type');
        [$bonds] = $this->makeEnv();
        $res = new RoomTypeResource($bonds);
        $res->createTables();

        $user = ['userId' => '11111111-1111-4111-8111-111111111111'];
        $admin = ['userId' => '22222222-2222-4222-8222-222222222222', 'isAdmin' => true];
        $mgr = ['userId' => '33333333-3333-4333-8333-333333333333', 'permissions' => ['roomType:manage']];

        $publicListEmpty = $res->handle('GET', '/room-types');
        $readMissing = $res->handle('GET', '/room-types/missing');
        $unauthCreate = $res->handle('POST', '/room-types', []);
        $nonAdminCreate = $res->handle('POST', '/room-types', [], [], $user);
        $badFields = $res->handle('POST', '/room-types', ['name' => 'King'], [], $admin);
        $badCap = $res->handle('POST', '/room-types', ['propertyId' => 'prop-1', 'name' => 'King', 'currency' => 'USD', 'capacity' => 0, 'baseRateCents' => 10000, 'totalUnits' => 5], [], $admin);
        $badRate = $res->handle('POST', '/room-types', ['propertyId' => 'prop-1', 'name' => 'King', 'currency' => 'USD', 'capacity' => 2, 'baseRateCents' => -1, 'totalUnits' => 5], [], $admin);
        $badUnits = $res->handle('POST', '/room-types', ['propertyId' => 'prop-1', 'name' => 'King', 'currency' => 'USD', 'capacity' => 2, 'baseRateCents' => 10000, 'totalUnits' => -1], [], $admin);

        $rt1 = $res->handle('POST', '/room-types', [
            'propertyId' => 'prop-1',
            'name' => 'Deluxe King',
            'description' => 'Ocean view',
            'capacity' => 2,
            'baseRateCents' => 19900,
            'currency' => 'USD',
            'amenities' => ['wifi', 'balcony'],
            'photos' => ['https://example.com/1.jpg'],
            'totalUnits' => 10,
            'metadata' => ['floor' => 3],
        ], [], $admin);
        $rt2 = $res->handle('POST', '/room-types', [
            'propertyId' => 'prop-1',
            'name' => 'Family Suite',
            'capacity' => 6,
            'baseRateCents' => 35000,
            'currency' => 'USD',
            'totalUnits' => 3,
            'active' => false,
        ], [], $mgr);
        $rt3 = $res->handle('POST', '/room-types', [
            'propertyId' => 'prop-2',
            'name' => 'Studio',
            'capacity' => 4,
            'baseRateCents' => 15000,
            'currency' => 'EUR',
            'totalUnits' => 8,
        ], [], $admin);

        $rt1Id = (string) $rt1['body']['id'];
        $rt2Id = (string) $rt2['body']['id'];

        $listAll = $res->handle('GET', '/room-types');
        $listProp1Active = $res->handle('GET', '/room-types', [], ['propertyId' => 'prop-1', 'activeOnly' => 'true']);
        $listMinCap4 = $res->handle('GET', '/room-types', [], ['minCapacity' => '4']);
        $readRt1 = $res->handle('GET', "/room-types/{$rt1Id}");

        $nonAdminUpdate = $res->handle('PATCH', "/room-types/{$rt1Id}", ['baseRateCents' => 100], [], $user);
        $badUpdateRate = $res->handle('PATCH', "/room-types/{$rt1Id}", ['baseRateCents' => -50], [], $admin);
        $updated = $res->handle('PATCH', "/room-types/{$rt1Id}", ['baseRateCents' => 21500, 'totalUnits' => 12, 'amenities' => ['wifi', 'spa']], [], $admin);
        $nonAdminDelete = $res->handle('DELETE', "/room-types/{$rt2Id}", [], [], $user);
        $deleted = $res->handle('DELETE', "/room-types/{$rt2Id}", [], [], $admin);
        $deleteMissing = $res->handle('DELETE', "/room-types/{$rt2Id}", [], [], $admin);

        // Verify direct row conversion parity (published room-type@1.0.9 assumes string JSON
        // in toRoomType, whereas SQLite JSONB auto-parses into JS objects).
        self::assertSame($ref['toRoomTypeDirect'], RoomTypeResource::toRoomType([
            'id' => 'rt-1',
            'propertyId' => 'prop-1',
            'name' => 'Deluxe King',
            'description' => 'Ocean view',
            'capacity' => 2,
            'baseRateCents' => 19900,
            'currency' => 'USD',
            'amenities' => json_encode(['wifi', 'balcony'], JSON_THROW_ON_ERROR),
            'photos' => json_encode(['https://example.com/1.jpg'], JSON_THROW_ON_ERROR),
            'totalUnits' => 10,
            'active' => true,
            'metadata' => json_encode(['floor' => 3], JSON_THROW_ON_ERROR),
            'createdAt' => '2026-01-01T00:00:00.000Z',
            'updatedAt' => '2026-01-01T00:00:00.000Z',
        ]));

        // Verify PHP properly preserves JSON columns end-to-end on SQLite
        self::assertSame(['wifi', 'balcony'], $rt1['body']['amenities']);
        self::assertSame(['https://example.com/1.jpg'], $rt1['body']['photos']);
        self::assertSame(['floor' => 3], $rt1['body']['metadata']);
        self::assertSame(['wifi', 'spa'], $updated['body']['amenities']);

        $stripJsonCols = static function (mixed $v): mixed {
            if (! is_array($v)) {
                return $v;
            }
            $walk = static function (mixed $x) use (&$walk): mixed {
                if (! is_array($x)) {
                    return $x;
                }
                unset($x['amenities'], $x['photos'], $x['metadata']);
                foreach ($x as $k => $item) {
                    $x[$k] = $walk($item);
                }

                return $x;
            };

            return $walk($v);
        };

        $checks = [
            'publicListEmpty' => $publicListEmpty,
            'readMissing' => $readMissing,
            'unauthCreate' => $unauthCreate,
            'nonAdminCreate' => $nonAdminCreate,
            'badFields' => $badFields,
            'badCap' => $badCap,
            'badRate' => $badRate,
            'badUnits' => $badUnits,
            'rt1' => $rt1,
            'rt2' => $rt2,
            'rt3' => $rt3,
            'listAll' => $listAll,
            'listProp1Active' => $listProp1Active,
            'listMinCap4' => $listMinCap4,
            'readRt1' => $readRt1,
            'nonAdminUpdate' => $nonAdminUpdate,
            'badUpdateRate' => $badUpdateRate,
            'updated' => $updated,
            'nonAdminDelete' => $nonAdminDelete,
            'deleted' => $deleted,
            'deleteMissing' => $deleteMissing,
        ];
        foreach ($checks as $key => $val) {
            $expected = ['status' => $ref[$key]['status'], 'body' => $ref[$key]['body']];
            self::assertSame(
                $stripJsonCols(self::scrub($expected)),
                $stripJsonCols(self::scrub($val)),
                "RoomType parity mismatch at {$key}",
            );
        }
    }

    public function test_resource_subscriber(): void
    {
        $ref = $this->reference('subscriber');
        [$bonds] = $this->makeEnv();
        $res = new SubscriberResource($bonds);
        $res->createTables();

        $user = ['userId' => '11111111-1111-4111-8111-111111111111'];
        $admin = ['userId' => '22222222-2222-4222-8222-222222222222', 'role' => 'admin'];

        $unauthSub = $res->handle('POST', '/subscribers', ['channel' => 'email', 'address' => 'a@example.com']);
        $nonAdminSub = $res->handle('POST', '/subscribers', ['channel' => 'email', 'address' => 'a@example.com'], [], $user);
        $badChannel = $res->handle('POST', '/subscribers', ['channel' => 'fax', 'address' => '123'], [], $admin);
        $badEmail = $res->handle('POST', '/subscribers', ['channel' => 'email', 'address' => 'not-an-email'], [], $admin);
        $badSms = $res->handle('POST', '/subscribers', ['channel' => 'sms', 'address' => 'abc'], [], $admin);
        $badWebhook = $res->handle('POST', '/subscribers', ['channel' => 'webhook', 'address' => 'ftp://example.com'], [], $admin);

        $s1 = $res->handle('POST', '/subscribers', ['channel' => 'email', 'address' => 'alice@example.com', 'topic' => 'incidents', 'metadata' => ['locale' => 'en']], [], $admin);
        self::assertSame(['Cache-Control' => 'no-store'], $s1['headers'] ?? []);
        $dupSub = $res->handle('POST', '/subscribers', ['channel' => 'email', 'address' => 'alice@example.com', 'topic' => 'incidents'], [], $admin);
        $s2 = $res->handle('POST', '/subscribers', ['channel' => 'sms', 'address' => '+14155551234', 'topic' => 'alerts'], [], $admin);
        $s3 = $res->handle('POST', '/subscribers', ['channel' => 'webhook', 'address' => 'https://hooks.example.com/status'], [], $admin);

        $confirmToken = (string) $s1['body']['confirmToken'];
        $unsubToken = (string) $s1['body']['unsubscribeToken'];
        $s1Id = (string) $s1['body']['subscriber']['id'];
        $s2Id = (string) $s2['body']['subscriber']['id'];

        $confirmInvalid = $res->handle('GET', '/subscribers/confirm/bogus-token');
        $confirm1 = $res->handle('GET', "/subscribers/confirm/{$confirmToken}");
        $confirmIdempotent = $res->handle('GET', "/subscribers/confirm/{$confirmToken}");
        self::assertSame($confirm1['body']['confirmedAt'], $confirmIdempotent['body']['confirmedAt']);

        $unsubInvalid = $res->handle('POST', '/subscribers/unsubscribe/bogus-unsub');
        $unsub1 = $res->handle('POST', "/subscribers/unsubscribe/{$unsubToken}");
        $unsubIdempotent = $res->handle('POST', "/subscribers/unsubscribe/{$unsubToken}");
        self::assertSame($unsub1['body']['unsubscribedAt'], $unsubIdempotent['body']['unsubscribedAt']);
        $confirmAfterUnsub = $res->handle('GET', "/subscribers/confirm/{$confirmToken}");

        $nonAdminList = $res->handle('GET', '/subscribers', [], [], $user);
        $listBadChannel = $res->handle('GET', '/subscribers', [], ['channel' => 'pigeon'], $admin);
        $listBadStatus = $res->handle('GET', '/subscribers', [], ['status' => 'deleted'], $admin);
        $listAll = $res->handle('GET', '/subscribers', [], [], $admin);
        $listFiltered = $res->handle('GET', '/subscribers', [], ['channel' => 'email', 'status' => 'unsubscribed', 'topic' => 'incidents'], $admin);
        $readS1 = $res->handle('GET', "/subscribers/{$s1Id}", [], [], $admin);
        $readMissing = $res->handle('GET', '/subscribers/missing', [], [], $admin);
        $delS2 = $res->handle('DELETE', "/subscribers/{$s2Id}", [], [], $admin);
        $delMissing = $res->handle('DELETE', "/subscribers/{$s2Id}", [], [], $admin);

        // Verify list/read never leak private tokens
        self::assertArrayNotHasKey('confirmToken', $readS1['body']);
        self::assertArrayNotHasKey('unsubscribeToken', $readS1['body']);

        $checks = [
            'unauthSub' => $unauthSub,
            'nonAdminSub' => $nonAdminSub,
            'badChannel' => $badChannel,
            'badEmail' => $badEmail,
            'badSms' => $badSms,
            'badWebhook' => $badWebhook,
            's1' => $s1,
            'dupSub' => $dupSub,
            's2' => $s2,
            's3' => $s3,
            'confirmInvalid' => $confirmInvalid,
            'confirm1' => $confirm1,
            'confirmIdempotent' => $confirmIdempotent,
            'unsubInvalid' => $unsubInvalid,
            'unsub1' => $unsub1,
            'unsubIdempotent' => $unsubIdempotent,
            'confirmAfterUnsub' => $confirmAfterUnsub,
            'nonAdminList' => $nonAdminList,
            'listBadChannel' => $listBadChannel,
            'listBadStatus' => $listBadStatus,
            'listFiltered' => $listFiltered,
            'readS1' => $readS1,
            'readMissing' => $readMissing,
            'delS2' => $delS2,
            'delMissing' => $delMissing,
        ];
        foreach ($checks as $key => $val) {
            $actual = ['status' => $val['status'], 'body' => $val['body']];
            $expected = ['status' => $ref[$key]['status'], 'body' => $ref[$key]['body']];
            self::assertSame(self::scrub($expected), self::scrub($actual), "Subscriber parity mismatch at {$key}");
        }
        self::assertSame($ref['listAll']['body']['total'], $listAll['body']['total']);
    }
}
