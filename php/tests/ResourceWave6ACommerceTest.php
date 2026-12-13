<?php

declare(strict_types=1);

namespace Molecule\Tests;

use DateTimeImmutable;
use DateTimeZone;
use Illuminate\Database\SQLiteConnection;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Providers\SqliteStore;
use Molecule\Resources\BookingResource;
use Molecule\Resources\CartResource;
use Molecule\Resources\GradeResource;
use Molecule\Resources\InventoryResource;
use Molecule\Resources\InvoiceResource;
use Molecule\Resources\JournalEntryResource;
use PDO;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class ResourceWave6ACommerceTest extends TestCase
{
    /** @return array<string,mixed> */
    private function runNode(string $target): array
    {
        if (! is_dir(__DIR__.'/../integration/published/node_modules')) {
            self::markTestSkipped('Requires published SQLite contracts');
        }
        $node = new Process(['node', __DIR__.'/../integration/published/resource-wave6a-commerce.mjs', $target], null, ['LOG_LEVEL' => 'silent']);
        $out = $node->mustRun()->getOutput();

        /** @var array<string,mixed> $decoded */
        $decoded = json_decode($out, true, flags: JSON_THROW_ON_ERROR);

        return $decoded;
    }

    /** @return array{bonds:Bonds,db:Database,pool:SQLiteConnection} */
    private function sqliteEnv(): array
    {
        $bonds = new Bonds;
        $bonds->bond('logger', new class
        {
            public function trace(string $m, mixed ...$a): void {}

            public function debug(string $m, mixed ...$a): void {}

            public function info(string $m, mixed ...$a): void {}

            public function warn(string $m, mixed ...$a): void {}

            public function error(string $m, mixed ...$a): void {}
        });
        $pool = new SQLiteConnection(new PDO('sqlite::memory:'), ':memory:', '', ['driver' => 'sqlite']);
        $db = new Database($bonds);
        $db->setPool($pool);
        $db->setStore(new SqliteStore($pool));

        return ['bonds' => $bonds, 'db' => $db, 'pool' => $pool];
    }

    public function test_resource_booking(): void
    {
        $ref = $this->runNode('resource-booking');
        ['bonds' => $bonds, 'pool' => $pool] = $this->sqliteEnv();
        BookingResource::installSchema($pool);
        $booking = new BookingResource($bonds);

        $u1 = '11111111-1234-4234-8234-111111111111';
        $u2 = '22222222-1234-4234-8234-222222222222';

        $unauth = $booking->dispatch('POST', '/bookings', [], [], null);
        $badDate = $booking->dispatch('POST', '/bookings', ['resourceType' => 'room', 'resourceId' => 'r1', 'startTime' => '2026-02-31', 'duration' => 60], [], $u1);
        $badDur = $booking->dispatch('POST', '/bookings', ['resourceType' => 'room', 'resourceId' => 'r1', 'startTime' => '2026-07-10T10:00:00.000Z', 'duration' => 0], [], $u1);

        $b1 = $booking->dispatch('POST', '/bookings', [
            'resourceType' => 'room',
            'resourceId' => 'r1',
            'startTime' => '2026-07-10T10:00:00.000Z',
            'duration' => 60,
            'notes' => 'Standup',
            'metadata' => ['team' => 'core'],
        ], [], $u1);
        $b1Id = (string) $b1['body']['id'];
        $conflict = $booking->dispatch('POST', '/bookings', [
            'resourceType' => 'room',
            'resourceId' => 'r1',
            'startTime' => '2026-07-10T10:30:00.000Z',
            'duration' => 60,
        ], [], $u2);
        $availBusy = $booking->dispatch('GET', '/bookings/availability/room/r1', [], ['date' => '2026-07-10', 'duration' => '60'], $u1);

        $getOther = $booking->dispatch('GET', "/bookings/{$b1Id}", [], [], $u2);
        $completeTooEarly = $booking->dispatch('POST', "/bookings/{$b1Id}/complete", [], [], $u1);
        $confirmed = $booking->dispatch('POST', "/bookings/{$b1Id}/confirm", [], [], $u1);
        $rescheduled = $booking->dispatch('PUT', "/bookings/{$b1Id}/reschedule", ['startTime' => '2026-07-10T12:00:00.000Z', 'duration' => 60], [], $u1);
        $completed = $booking->dispatch('POST', "/bookings/{$b1Id}/complete", [], [], $u1);
        $cancelCompleted = $booking->dispatch('POST', "/bookings/{$b1Id}/cancel", ['reason' => 'late'], [], $u1);

        $b2 = $booking->dispatch('POST', '/bookings', [
            'resourceType' => 'room',
            'resourceId' => 'r1',
            'startTime' => '2026-07-10T10:00:00.000Z',
            'duration' => 60,
        ], [], $u1);
        $b2Id = (string) $b2['body']['id'];
        $cancelled = $booking->dispatch('POST', "/bookings/{$b2Id}/cancel", ['reason' => 'changed plans'], [], $u1);
        $rebookFreed = $booking->dispatch('POST', '/bookings', [
            'resourceType' => 'room',
            'resourceId' => 'r1',
            'startTime' => '2026-07-10T10:00:00.000Z',
            'duration' => 60,
        ], [], $u2);
        $listU1 = $booking->dispatch('GET', '/bookings', [], [], $u1);
        $listU1Cancelled = $booking->dispatch('GET', '/bookings', [], ['status' => 'cancelled'], $u1);

        $slotAvail = static function (array $slots, string $iso): ?bool {
            foreach ($slots as $s) {
                if ($s['startTime'] === $iso) {
                    return (bool) $s['available'];
                }
            }

            return null;
        };

        $actual = [
            'unauth' => ['status' => $unauth['status'], 'errorKey' => $unauth['body']['errorKey']],
            'badDate' => ['status' => $badDate['status'], 'errorKey' => $badDate['body']['errorKey']],
            'badDur' => ['status' => $badDur['status'], 'errorKey' => $badDur['body']['errorKey']],
            'b1' => ['status' => $b1['status'], 'state' => $b1['body']['status'], 'endTime' => $b1['body']['endTime'], 'metadata' => $b1['body']['metadata']],
            'conflict' => ['status' => $conflict['status'], 'errorKey' => $conflict['body']['errorKey']],
            'avail10Hour' => $slotAvail($availBusy['body'], '2026-07-10T10:00:00.000Z'),
            'avail11Hour' => $slotAvail($availBusy['body'], '2026-07-10T11:00:00.000Z'),
            'availSlotCount' => count($availBusy['body']),
            'getOther' => ['status' => $getOther['status'], 'errorKey' => $getOther['body']['errorKey']],
            'completeTooEarly' => ['status' => $completeTooEarly['status'], 'errorKey' => $completeTooEarly['body']['errorKey']],
            'confirmedStatus' => $confirmed['body']['status'],
            'rescheduledTimes' => [$rescheduled['body']['startTime'], $rescheduled['body']['endTime']],
            'completedStatus' => $completed['body']['status'],
            'cancelCompleted' => ['status' => $cancelCompleted['status'], 'errorKey' => $cancelCompleted['body']['errorKey']],
            'cancelledReason' => $cancelled['body']['metadata']['cancellationReason'] ?? null,
            'rebookFreedStatus' => $rebookFreed['status'],
            'listU1Total' => $listU1['body']['total'],
            'listU1CancelledTotal' => $listU1Cancelled['body']['total'],
        ];

        self::assertSame($ref, $actual);
    }

    public function test_resource_cart(): void
    {
        $ref = $this->runNode('resource-cart');
        ['bonds' => $bonds, 'db' => $db, 'pool' => $pool] = $this->sqliteEnv();
        CartResource::installSchema($pool);
        $cart = new CartResource($bonds);

        $u1 = '11111111-1234-4234-8234-111111111111';
        $u2 = '22222222-1234-4234-8234-222222222222';
        $db->getStore()->create('coupons', ['code' => 'SAVE15', 'type' => 'percentage', 'value' => 15, 'active' => true]);
        $db->getStore()->create('coupons', ['code' => 'FLAT50', 'type' => 'fixed', 'value' => 50, 'active' => true]);
        $db->getStore()->create('coupons', ['code' => 'EXPIRED', 'type' => 'fixed', 'value' => 5, 'active' => false]);

        $unauth = $cart->dispatch('GET', '/cart', [], null);
        $summaryEmpty = $cart->dispatch('GET', '/cart/summary', [], $u1);
        $badPrice = $cart->dispatch('POST', '/cart/items', ['productId' => 'p1', 'name' => 'Mug', 'price' => -1, 'quantity' => 1], $u1);
        $badQty = $cart->dispatch('POST', '/cart/items', ['productId' => 'p1', 'name' => 'Mug', 'price' => 10, 'quantity' => 0], $u1);

        $add1 = $cart->dispatch('POST', '/cart/items', ['productId' => 'p1', 'name' => 'Mug', 'price' => 19.995, 'quantity' => 2], $u1);
        $addMerge = $cart->dispatch('POST', '/cart/items', ['productId' => 'p1', 'name' => 'Mug', 'price' => 19.995, 'quantity' => 1], $u1);
        $add2 = $cart->dispatch('POST', '/cart/items', ['productId' => 'p2', 'variantId' => 'lg', 'name' => 'Shirt', 'price' => 12.5, 'quantity' => 1], $u1);

        $item1Id = (string) $add2['body']['items'][0]['id'];
        $otherUpd = $cart->dispatch('PUT', "/cart/items/{$item1Id}", ['quantity' => 5], $u2);
        $updQty = $cart->dispatch('PUT', "/cart/items/{$item1Id}", ['quantity' => 2], $u1);

        $badCoupon = $cart->dispatch('POST', '/cart/coupon', ['code' => 'EXPIRED'], $u1);
        $pctCoupon = $cart->dispatch('POST', '/cart/coupon', ['code' => 'SAVE15'], $u1);
        $summaryWithCoupon = $cart->dispatch('GET', '/cart/summary', [], $u1);
        $fixedClamp = $cart->dispatch('POST', '/cart/coupon', ['code' => 'FLAT50'], $u1);
        $removedCoupon = $cart->dispatch('DELETE', '/cart/coupon', [], $u1);
        $removedItem = $cart->dispatch('DELETE', "/cart/items/{$item1Id}", [], $u1);
        $cleared = $cart->dispatch('DELETE', '/cart', [], $u1);
        $afterClear = $cart->dispatch('GET', '/cart', [], $u1);

        $actual = [
            'unauth' => ['status' => $unauth['status'], 'errorKey' => $unauth['body']['errorKey']],
            'summaryEmpty' => $summaryEmpty['body'],
            'badPrice' => ['status' => $badPrice['status'], 'errorKey' => $badPrice['body']['errorKey']],
            'badQty' => ['status' => $badQty['status'], 'errorKey' => $badQty['body']['errorKey']],
            'add1Totals' => [$add1['status'], $add1['body']['items'][0]['price'], $add1['body']['subtotal']],
            'mergeCheck' => [count($addMerge['body']['items']), $addMerge['body']['items'][0]['quantity'], $addMerge['body']['subtotal']],
            'twoItemsTotals' => [count($add2['body']['items']), $add2['body']['subtotal'], $add2['body']['total']],
            'otherUpd' => ['status' => $otherUpd['status'], 'errorKey' => $otherUpd['body']['errorKey']],
            'updQtyTotals' => [$updQty['body']['subtotal'], $updQty['body']['total']],
            'badCoupon' => ['status' => $badCoupon['status'], 'errorKey' => $badCoupon['body']['errorKey']],
            'pctCoupon' => [$pctCoupon['body']['subtotal'], $pctCoupon['body']['discount'], $pctCoupon['body']['total']],
            'summaryWithCoupon' => $summaryWithCoupon['body'],
            'fixedClamp' => [$fixedClamp['body']['subtotal'], $fixedClamp['body']['discount'], $fixedClamp['body']['total']],
            'removedCoupon' => [$removedCoupon['body']['discount'], $removedCoupon['body']['total']],
            'removedItemCount' => count($removedItem['body']['items']),
            'clearedStatus' => $cleared['status'],
            'afterClearEmpty' => $afterClear['body']['items'] === [] && $afterClear['body']['total'] === 0,
        ];

        self::assertSame($ref, $actual);
    }

    public function test_resource_inventory(): void
    {
        $ref = $this->runNode('resource-inventory');
        ['bonds' => $bonds, 'pool' => $pool] = $this->sqliteEnv();
        InventoryResource::installSchema($pool);
        $inv = new InventoryResource($bonds);

        $u1 = ['userId' => '11111111-1234-4234-8234-111111111111'];
        $u2 = ['userId' => '22222222-1234-4234-8234-222222222222'];
        $admin = ['userId' => '33333333-1234-4234-8234-333333333333', 'role' => 'admin'];

        $updateNonAdmin = $inv->dispatch('PUT', '/inventory/sku-1', ['type' => 'set', 'quantity' => 20], [], $u1);
        $setStock = $inv->dispatch('PUT', '/inventory/sku-1', ['type' => 'set', 'quantity' => 15, 'reason' => 'initial'], [], $admin);
        $addStock = $inv->dispatch('PUT', '/inventory/sku-1', ['type' => 'add', 'quantity' => 5], [], $admin);
        $getStockOk = $inv->dispatch('GET', '/inventory/sku-1', [], [], $u1);

        $res1 = $inv->dispatch('POST', '/inventory/sku-1/reserve', ['quantity' => 12, 'orderId' => 'ord-1'], [], $u1);
        $res1Id = (string) $res1['body']['id'];
        $resTooMany = $inv->dispatch('POST', '/inventory/sku-1/reserve', ['quantity' => 10, 'orderId' => 'ord-2'], [], $u2);
        $removeBelowRes = $inv->dispatch('PUT', '/inventory/sku-1', ['type' => 'remove', 'quantity' => 10], [], $admin);
        $alertsNow = $inv->dispatch('GET', '/inventory/alerts', [], [], $u1);

        $releaseOther = $inv->dispatch('DELETE', "/inventory/reservations/{$res1Id}", [], [], $u2);
        $confirmOwner = $inv->dispatch('POST', "/inventory/reservations/{$res1Id}/confirm", [], [], $u1);
        $afterConfirm = $inv->dispatch('GET', '/inventory/sku-1', [], [], $u1);

        $res2 = $inv->dispatch('POST', '/inventory/sku-1/reserve', ['quantity' => 3, 'orderId' => 'ord-3'], [], $u2);
        $res2Id = (string) $res2['body']['id'];
        $releaseAdmin = $inv->dispatch('DELETE', "/inventory/reservations/{$res2Id}", [], [], $admin);
        $afterRelease = $inv->dispatch('GET', '/inventory/sku-1', [], [], $u1);

        $bulk = $inv->dispatch('POST', '/inventory/bulk', [
            'adjustments' => [
                ['productId' => 'sku-2', 'type' => 'set', 'quantity' => 4],
                ['productId' => 'sku-bad', 'type' => 'set', 'quantity' => -5],
            ],
        ], [], $admin);
        $movements = $inv->dispatch('GET', '/inventory/sku-1/movements', [], ['page' => '1', 'limit' => '20'], $u1);

        $movementTypes = array_map(static fn (array $m): array => [$m['type'], $m['quantity']], $movements['body']['data']);
        usort($movementTypes, static fn (array $a, array $b): int => strcmp($a[0].','.$a[1], $b[0].','.$b[1]));

        $actual = [
            'updateNonAdmin' => ['status' => $updateNonAdmin['status'], 'errorKey' => $updateNonAdmin['body']['errorKey']],
            'setStock' => $setStock['body'],
            'addStock' => $addStock['body'],
            'getStockOk' => $getStockOk['body'],
            'res1Status' => $res1['status'],
            'resTooMany' => ['status' => $resTooMany['status'], 'errorKey' => $resTooMany['body']['errorKey']],
            'removeBelowRes' => ['status' => $removeBelowRes['status'], 'errorKey' => $removeBelowRes['body']['errorKey']],
            'alertsCount' => count($alertsNow['body']),
            'alertsFirst' => $alertsNow['body'][0],
            'releaseOther' => ['status' => $releaseOther['status'], 'errorKey' => $releaseOther['body']['errorKey']],
            'confirmOwnerStatus' => $confirmOwner['status'],
            'afterConfirm' => $afterConfirm['body'],
            'releaseAdminStatus' => $releaseAdmin['status'],
            'afterRelease' => $afterRelease['body'],
            'bulkSummary' => ['total' => $bulk['body']['total'], 'succeeded' => $bulk['body']['succeeded'], 'failed' => $bulk['body']['failed'], 'err1' => $bulk['body']['results'][1]['error']],
            'movementsTotal' => $movements['body']['total'],
            'movementTypes' => $movementTypes,
        ];

        self::assertSame($ref, $actual);
    }

    public function test_resource_invoice(): void
    {
        $ref = $this->runNode('resource-invoice');
        ['bonds' => $bonds, 'pool' => $pool] = $this->sqliteEnv();
        InvoiceResource::installSchema($pool);
        $inv = new InvoiceResource($bonds);

        $u1 = '11111111-1234-4234-8234-111111111111';
        $u2 = '22222222-1234-4234-8234-222222222222';

        $totalsCheck = InvoiceResource::computeTotals(
            [
                ['description' => 'Consulting', 'quantity' => 10, 'unit_price' => 250],
                ['description' => 'Hosting', 'quantity' => 3, 'unit_price' => 19.99],
            ],
            8.5,
        );

        $unauth = $inv->dispatch('GET', '/', [], [], null);
        $inv1 = $inv->dispatch('POST', '/', [
            'client_id' => 'acme-co',
            'items' => [['description' => 'Consulting', 'quantity' => 10, 'unit_price' => 250]],
            'tax_rate' => 8.5,
            'due_date' => '2026-12-31',
            'notes' => 'Net 30',
        ], [], $u1);
        $inv2 = $inv->dispatch('POST', '/', [
            'client_id' => 'beta-co',
            'items' => [['description' => 'Audit', 'quantity' => 1, 'unit_price' => 100]],
        ], [], $u1);

        $inv1Id = (string) $inv1['body']['id'];
        $inv2Id = (string) $inv2['body']['id'];

        $readOther = $inv->dispatch('GET', "/{$inv1Id}", [], [], $u2);
        $partialPay = $inv->dispatch('POST', "/{$inv1Id}/payment", ['amount' => 1000], [], $u1);
        $finalPay = $inv->dispatch('POST', "/{$inv1Id}/payment", ['amount' => 1712.5], [], $u1);
        $updItems = $inv->dispatch('PUT', "/{$inv2Id}", [
            'items' => [['description' => 'Audit', 'quantity' => 2, 'unit_price' => 100]],
            'tax_rate' => 10,
            'status' => 'sent',
        ], [], $u1);
        $listU1 = $inv->dispatch('GET', '/', [], [], $u1);
        $delOther = $inv->dispatch('DELETE', "/{$inv2Id}", [], [], $u2);
        $delOwner = $inv->dispatch('DELETE', "/{$inv2Id}", [], [], $u1);

        $actual = [
            'totalsCheck' => $totalsCheck,
            'unauthStatus' => $unauth['status'],
            'inv1Money' => [$inv1['body']['status'], $inv1['body']['subtotal'], $inv1['body']['tax_amount'], $inv1['body']['total'], $inv1['body']['due_date']],
            'numbers' => [$inv1['body']['number'], $inv2['body']['number']],
            'readOtherStatus' => $readOther['status'],
            'partialPay' => [$partialPay['body']['status'], $partialPay['body']['amount_paid'], $partialPay['body']['paid_at'] === null],
            'finalPay' => [$finalPay['body']['status'], $finalPay['body']['amount_paid'], $finalPay['body']['paid_at'] !== null],
            'updItems' => [$updItems['body']['status'], $updItems['body']['subtotal'], $updItems['body']['tax_amount'], $updItems['body']['total']],
            'listU1Total' => $listU1['body']['total'],
            'delStatuses' => [$delOther['status'], $delOwner['status']],
        ];

        self::assertSame($ref, $actual);
    }

    public function test_resource_journal_entry(): void
    {
        $ref = $this->runNode('resource-journal-entry');
        ['bonds' => $bonds, 'pool' => $pool] = $this->sqliteEnv();
        JournalEntryResource::installSchema($pool);
        $journal = new JournalEntryResource($bonds);

        $u1 = '11111111-1234-4234-8234-111111111111';
        $u2 = '22222222-1234-4234-8234-222222222222';

        $today = new DateTimeImmutable('now', new DateTimeZone('UTC'));
        $day0 = $today->format('Y-m-d\TH:i:s.v\Z');
        $day1 = $today->modify('-1 day')->format('Y-m-d\TH:i:s.v\Z');
        $day2 = $today->modify('-2 days')->format('Y-m-d\TH:i:s.v\Z');

        $unauth = $journal->dispatch('GET', '/entries', [], [], null);
        $e1 = $journal->dispatch('POST', '/entries', [
            'title' => 'Day 1',
            'body' => 'Felt   great today with   friends',
            'mood' => 'radiant',
            'tags' => ['gratitude', 'friends'],
            'written_at' => $day0,
        ], [], $u1);
        $journal->dispatch('POST', '/entries', [
            'title' => 'Yesterday',
            'body' => 'Quiet walk, "calm" evening',
            'mood' => 'good',
            'tags' => ['walk'],
            'written_at' => $day1,
        ], [], $u1);
        $e3 = $journal->dispatch('POST', '/entries', [
            'title' => 'Two days ago',
            'body' => 'Reading book',
            'written_at' => $day2,
        ], [], $u1);

        $e1Id = (string) $e1['body']['id'];
        $e3Id = (string) $e3['body']['id'];

        $readOther = $journal->dispatch('GET', "/entries/{$e1Id}", [], [], $u2);
        $upd = $journal->dispatch('PUT', "/entries/{$e1Id}", [
            'title' => 'Day 1 Updated',
            'body' => 'Updated four words here',
            'mood' => 'low',
            'tags' => ['updated'],
        ], [], $u1);
        $streak = $journal->dispatch('GET', '/streak', [], [], $u1);
        $badExport = $journal->dispatch('GET', '/export/xml', [], [], $u1);
        $csvExport = $journal->dispatch('GET', '/export/csv', [], [], $u1);
        $txtExport = $journal->dispatch('GET', '/export/txt', [], [], $u1);
        $listU1 = $journal->dispatch('GET', '/entries', [], [], $u1);
        $delOther = $journal->dispatch('DELETE', "/entries/{$e3Id}", [], [], $u2);
        $delOwner = $journal->dispatch('DELETE', "/entries/{$e3Id}", [], [], $u1);
        $streakAfterDel = $journal->dispatch('GET', '/streak', [], [], $u1);

        $norm = array_map(
            static function (?int $s): int|float {
                $v = JournalEntryResource::normalizeScore($s);

                return floor($v) === $v ? (int) $v : $v;
            },
            [null, 1, 3, 5],
        );

        $actual = [
            'helpers' => [
                'levels' => array_map(static fn (int $s): string => JournalEntryResource::levelByScore($s), [0, 1, 2, 3, 4, 5, 9]),
                'norm' => $norm,
            ],
            'unauthStatus' => $unauth['status'],
            'e1Shape' => [$e1['status'], $e1['body']['mood'], $e1['body']['word_count'], $e1['body']['preview'], $e1['body']['tags']],
            'readOtherStatus' => $readOther['status'],
            'updShape' => [$upd['body']['title'], $upd['body']['mood'], $upd['body']['word_count'], $upd['body']['tags']],
            'streak' => $streak['body']['streak'],
            'badExport' => ['status' => $badExport['status'], 'error' => $badExport['body']['error']],
            'csvHeader' => explode("\n", (string) $csvExport['body'])[0],
            'csvHasEscapedQuote' => str_contains((string) $csvExport['body'], '""calm""'),
            'txtHasHeader' => str_starts_with((string) $txtExport['body'], 'Journal export — '),
            'listCount' => count($listU1['body']),
            'delStatuses' => [$delOther['status'], $delOwner['status']],
            'streakAfterDel' => $streakAfterDel['body']['streak'],
        ];

        self::assertSame($ref, $actual);
    }

    public function test_resource_grade(): void
    {
        $ref = $this->runNode('resource-grade');
        ['bonds' => $bonds, 'pool' => $pool] = $this->sqliteEnv();
        GradeResource::installSchema($pool);
        $grades = new GradeResource($bonds);

        $s1 = ['userId' => '11111111-1234-4234-8234-111111111111'];
        $s2 = ['userId' => '22222222-1234-4234-8234-222222222222'];
        $admin = ['userId' => '33333333-1234-4234-8234-333333333333', 'isAdmin' => true];
        $enr1 = 'aaaa1111-1234-4234-8234-111111111111';
        $enr2 = 'aaaa2222-1234-4234-8234-111111111111';
        $c1 = 'cccc1111-1234-4234-8234-111111111111';
        $c2 = 'cccc2222-1234-4234-8234-111111111111';
        $a1 = 'dddd1111-1234-4234-8234-111111111111';
        $a2 = 'dddd2222-1234-4234-8234-111111111111';

        $scale = GradeResource::defaultGradeScale();

        $createNonAdmin = $grades->dispatch('POST', '/grades', [
            'enrollmentId' => $enr1, 'assignmentId' => $a1, 'userId' => $s1['userId'], 'courseId' => $c1, 'scorePoints' => 90, 'maxPoints' => 100,
        ], [], $s1);
        $createOutOfRange = $grades->dispatch('POST', '/grades', [
            'enrollmentId' => $enr1, 'assignmentId' => $a1, 'userId' => $s1['userId'], 'courseId' => $c1, 'scorePoints' => 105, 'maxPoints' => 100,
        ], [], $admin);

        $g1 = $grades->dispatch('POST', '/grades', [
            'enrollmentId' => $enr1, 'assignmentId' => $a1, 'userId' => $s1['userId'], 'courseId' => $c1, 'scorePoints' => 95, 'maxPoints' => 100, 'scale' => $scale,
        ], [], $admin);
        $gDup = $grades->dispatch('POST', '/grades', [
            'enrollmentId' => $enr1, 'assignmentId' => $a1, 'userId' => $s1['userId'], 'courseId' => $c1, 'scorePoints' => 80, 'maxPoints' => 100,
        ], [], $admin);
        $gWrongStudent = $grades->dispatch('POST', '/grades', [
            'enrollmentId' => $enr1, 'assignmentId' => $a2, 'userId' => $s2['userId'], 'courseId' => $c1, 'scorePoints' => 80, 'maxPoints' => 100,
        ], [], $admin);
        $g2 = $grades->dispatch('POST', '/grades', [
            'enrollmentId' => $enr1, 'assignmentId' => $a2, 'userId' => $s1['userId'], 'courseId' => $c1, 'scorePoints' => 45, 'maxPoints' => 50, 'scale' => $scale,
        ], [], $admin);
        $g3 = $grades->dispatch('POST', '/grades', [
            'enrollmentId' => $enr2, 'assignmentId' => $a1, 'userId' => $s1['userId'], 'courseId' => $c2, 'scorePoints' => 85, 'maxPoints' => 100, 'scale' => $scale,
        ], [], $admin);

        $avgSelf = $grades->dispatch('GET', "/enrollments/{$enr1}/grade-average", [], [], $s1);
        $avgRaw = $grades->dispatch('GET', "/enrollments/{$enr1}/grade-average", [], ['scale' => 'raw'], $s1);
        $avgOther = $grades->dispatch('GET', "/enrollments/{$enr1}/grade-average", [], [], $s2);

        $gpaSelf = $grades->dispatch('GET', "/users/{$s1['userId']}/gpa", [], [], $s1);
        $gpaOther = $grades->dispatch('GET', "/users/{$s1['userId']}/gpa", [], [], $s2);
        $transcriptSelf = $grades->dispatch('GET', "/users/{$s1['userId']}/transcript", [], [], $s1);

        $listS2ForS1 = $grades->dispatch('GET', '/grades', [], ['userId' => $s1['userId']], $s2);
        $readOther = $grades->dispatch('GET', '/grades/'.$g1['body']['id'], [], [], $s2);
        $updGrade = $grades->dispatch('PATCH', '/grades/'.$g3['body']['id'], ['scorePoints' => 75, 'scale' => $scale], [], $admin);
        $delNonAdmin = $grades->dispatch('DELETE', '/grades/'.$g2['body']['id'], [], [], $s1);
        $delAdmin = $grades->dispatch('DELETE', '/grades/'.$g2['body']['id'], [], [], $admin);

        $actual = [
            'createNonAdmin' => ['status' => $createNonAdmin['status'], 'errorKey' => $createNonAdmin['body']['errorKey']],
            'createOutOfRange' => ['status' => $createOutOfRange['status'], 'errorKey' => $createOutOfRange['body']['errorKey']],
            'g1Letter' => $g1['body']['letter'],
            'gDup' => ['status' => $gDup['status'], 'errorKey' => $gDup['body']['errorKey']],
            'gWrongStudent' => ['status' => $gWrongStudent['status'], 'errorKey' => $gWrongStudent['body']['errorKey']],
            'avgSelf' => [
                'earnedPoints' => $avgSelf['body']['earnedPoints'],
                'possiblePoints' => $avgSelf['body']['possiblePoints'],
                'letter' => $avgSelf['body']['letter'],
                'gradeCount' => $avgSelf['body']['gradeCount'],
            ],
            'avgRawLetter' => $avgRaw['body']['letter'],
            'avgOther' => ['status' => $avgOther['status'], 'errorKey' => $avgOther['body']['errorKey']],
            'gpaSelf' => $gpaSelf['body'],
            'gpaOther' => ['status' => $gpaOther['status'], 'errorKey' => $gpaOther['body']['errorKey']],
            'transcriptGpa' => $transcriptSelf['body']['gpa'],
            'transcriptLineCount' => count($transcriptSelf['body']['lines']),
            'listS2ForceScopedCount' => count($listS2ForS1['body']['data']),
            'readOther' => ['status' => $readOther['status'], 'errorKey' => $readOther['body']['errorKey']],
            'updLetter' => $updGrade['body']['letter'],
            'delStatuses' => [$delNonAdmin['status'], $delAdmin['status']],
        ];

        self::assertSame($ref, $actual);
    }
}
