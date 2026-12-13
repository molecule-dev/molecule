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
 * Owner-scoped invoice CRUD, line-item decimal totals/tax, auto-numbering, and payment recording (`@molecule/api-resource-invoice`).
 */
final readonly class InvoiceResource
{
    public const string TABLE = 'invoices';

    public const int MAX_CENTS = 999_999_999_999;

    public const float MAX_AMOUNT = 9_999_999_999.99;

    /** @var list<string> */
    public const array INVOICE_STATUSES = ['draft', 'sent', 'partial', 'paid', 'overdue', 'void'];

    private Database $database;

    private I18n $i18n;

    public function __construct(Bonds $bonds, ?I18n $i18n = null)
    {
        $this->database = new Database($bonds);
        $this->i18n = $i18n ?? new I18n($bonds);
    }

    public static function schemaSql(): string
    {
        return <<<'SQL'
CREATE TABLE IF NOT EXISTS "invoices" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "user_id" TEXT NOT NULL,
  "client_id" VARCHAR(255) NOT NULL,
  "number" VARCHAR(64) NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'sent', 'partial', 'paid', 'overdue', 'void')),
  "items" TEXT NOT NULL DEFAULT '[]',
  "subtotal" REAL NOT NULL DEFAULT 0,
  "tax_rate" REAL NOT NULL DEFAULT 0 CHECK ("tax_rate" BETWEEN 0 AND 100),
  "tax_amount" REAL NOT NULL DEFAULT 0,
  "total" REAL NOT NULL DEFAULT 0,
  "amount_paid" REAL NOT NULL DEFAULT 0 CHECK ("amount_paid" >= 0),
  "currency" VARCHAR(8) NOT NULL DEFAULT 'USD',
  "issue_date" TEXT NOT NULL DEFAULT CURRENT_DATE,
  "due_date" TEXT,
  "paid_at" TEXT,
  "notes" TEXT,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "invoices_user_id_index" ON "invoices" ("user_id");
CREATE INDEX IF NOT EXISTS "invoices_client_id_index" ON "invoices" ("client_id");
CREATE INDEX IF NOT EXISTS "invoices_status_index" ON "invoices" ("status");
CREATE INDEX IF NOT EXISTS "invoices_issue_date_index" ON "invoices" ("issue_date");
SQL;
    }

    public static function installSchema(PDO|Connection $db): void
    {
        $pdo = $db instanceof Connection ? $db->getPdo() : $db;
        foreach (array_filter(array_map('trim', explode(';', self::schemaSql()))) as $statement) {
            $pdo->exec($statement);
        }
    }

    /**
     * Compute subtotal, tax_amount, and total from line items and tax rate (0-100).
     *
     * @param  list<array{description:string,quantity:int|float,unit_price:int|float}>  $items
     * @return array{subtotal:int|float,tax_amount:int|float,total:int|float}
     */
    public static function computeTotals(array $items, int|float $taxRate): array
    {
        $sum = 0.0;
        foreach ($items as $item) {
            $sum += ((float) $item['quantity']) * ((float) $item['unit_price']);
        }
        $subtotalCents = (int) round($sum * 100.0, 0, PHP_ROUND_HALF_UP);
        $taxCents = (int) round(($subtotalCents * (float) $taxRate) / 100.0, 0, PHP_ROUND_HALF_UP);

        return [
            'subtotal' => self::money($subtotalCents),
            'tax_amount' => self::money($taxCents),
            'total' => self::money($subtotalCents + $taxCents),
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    public static function toInvoice(array $row): array
    {
        $items = $row['items'] ?? [];
        if (is_string($items)) {
            $decoded = json_decode($items, true);
            $items = is_array($decoded) ? $decoded : [];
        }

        return [
            'id' => (string) ($row['id'] ?? ''),
            'user_id' => (string) ($row['user_id'] ?? ''),
            'client_id' => (string) ($row['client_id'] ?? ''),
            'number' => (string) ($row['number'] ?? ''),
            'status' => (string) ($row['status'] ?? 'draft'),
            'items' => $items,
            'subtotal' => self::cleanNum((float) ($row['subtotal'] ?? 0)),
            'tax_rate' => self::cleanNum((float) ($row['tax_rate'] ?? 0)),
            'tax_amount' => self::cleanNum((float) ($row['tax_amount'] ?? 0)),
            'total' => self::cleanNum((float) ($row['total'] ?? 0)),
            'amount_paid' => self::cleanNum((float) ($row['amount_paid'] ?? 0)),
            'currency' => (string) ($row['currency'] ?? 'USD'),
            'issue_date' => self::toDateString($row['issue_date'] ?? null) ?? '',
            'due_date' => self::toDateString($row['due_date'] ?? null),
            'paid_at' => isset($row['paid_at']) && $row['paid_at'] !== '' ? (string) $row['paid_at'] : null,
            'notes' => isset($row['notes']) ? (string) $row['notes'] : null,
            'created_at' => (string) ($row['created_at'] ?? ''),
            'updated_at' => (string) ($row['updated_at'] ?? ''),
        ];
    }

    /**
     * @param  array{client_id?:?string,status?:?string,page?:?int,limit?:?int}  $opts
     * @return array{data:list<array<string,mixed>>,total:int,page:int,limit:int}
     */
    public function listInvoicesForUser(string $userId, array $opts = []): array
    {
        $page = self::positivePage($opts['page'] ?? null, 1);
        $limit = self::positivePage($opts['limit'] ?? null, 50);
        $where = [['field' => 'user_id', 'operator' => '=', 'value' => $userId]];
        if (isset($opts['client_id']) && $opts['client_id'] !== '') {
            $where[] = ['field' => 'client_id', 'operator' => '=', 'value' => $opts['client_id']];
        }
        if (isset($opts['status']) && $opts['status'] !== '') {
            $where[] = ['field' => 'status', 'operator' => '=', 'value' => $opts['status']];
        }
        $store = $this->store();
        $rows = $store->findMany(self::TABLE, [
            'where' => $where,
            'orderBy' => [
                ['field' => 'issue_date', 'direction' => 'desc'],
                ['field' => 'created_at', 'direction' => 'desc'],
                ['field' => 'id', 'direction' => 'asc'],
            ],
            'limit' => $limit,
            'offset' => ($page - 1) * $limit,
        ]);
        $total = $store->count(self::TABLE, $where);

        return ['data' => array_map(self::toInvoice(...), $rows), 'total' => $total, 'page' => $page, 'limit' => $limit];
    }

    /** @return array<string,mixed>|null */
    public function getInvoiceForUser(string $invoiceId, string $userId): ?array
    {
        $row = $this->store()->findById(self::TABLE, $invoiceId);
        if ($row === null || (string) $row['user_id'] !== $userId) {
            return null;
        }

        return self::toInvoice($row);
    }

    /**
     * @param  array{client_id:string,items:list<array{description:string,quantity:int|float,unit_price:int|float}>,due_date?:?string,notes?:?string,tax_rate?:int|float,currency?:string}  $data
     * @return array<string,mixed>
     */
    public function createInvoiceForUser(string $userId, array $data): array
    {
        $taxRate = $data['tax_rate'] ?? 0;
        $totals = self::computeTotals($data['items'], $taxRate);
        $due = self::validateDueDate($data['due_date'] ?? null);

        return $this->writeInvoice(function () use ($userId, $data, $taxRate, $totals, $due): array {
            $number = $this->nextInvoiceNumber($userId);
            $now = self::isoNow();
            $today = substr($now, 0, 10);
            $result = $this->store()->create(self::TABLE, [
                'user_id' => $userId,
                'client_id' => $data['client_id'],
                'number' => $number,
                'status' => 'draft',
                'items' => $data['items'],
                'subtotal' => $totals['subtotal'],
                'tax_rate' => $taxRate,
                'tax_amount' => $totals['tax_amount'],
                'total' => $totals['total'],
                'amount_paid' => 0,
                'currency' => $data['currency'] ?? 'USD',
                'issue_date' => $today,
                'due_date' => $due,
                'paid_at' => null,
                'notes' => $data['notes'] ?? null,
                'created_at' => $now,
                'updated_at' => $now,
            ]);

            return self::toInvoice($result['data'] ?? []);
        });
    }

    /**
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>|null
     */
    public function updateInvoiceForUser(string $invoiceId, string $userId, array $patch): ?array
    {
        return $this->writeInvoice(function () use ($invoiceId, $userId, $patch): ?array {
            $existing = $this->store()->findById(self::TABLE, $invoiceId);
            if ($existing === null || (string) $existing['user_id'] !== $userId) {
                return null;
            }
            $updates = $patch;
            if (array_key_exists('due_date', $patch)) {
                $updates['due_date'] = self::validateDueDate(is_string($patch['due_date']) ? $patch['due_date'] : null);
            }
            if (array_key_exists('items', $patch) || array_key_exists('tax_rate', $patch)) {
                $existingInvoice = self::toInvoice($existing);
                /** @var list<array{description:string,quantity:int|float,unit_price:int|float}> $items */
                $items = array_key_exists('items', $patch) && is_array($patch['items']) ? $patch['items'] : $existingInvoice['items'];
                $taxRate = array_key_exists('tax_rate', $patch) ? (float) $patch['tax_rate'] : (float) $existing['tax_rate'];
                $totals = self::computeTotals($items, $taxRate);
                $updates['subtotal'] = $totals['subtotal'];
                $updates['tax_amount'] = $totals['tax_amount'];
                $updates['total'] = $totals['total'];
            }
            $now = self::isoNow();
            $updates['updated_at'] = $now;
            if (($patch['status'] ?? null) === 'paid' && (string) $existing['status'] !== 'paid') {
                $updates['paid_at'] = $now;
                $updates['amount_paid'] = $updates['total'] ?? self::cleanNum((float) $existing['total']);
            }
            $this->store()->updateById(self::TABLE, $invoiceId, $updates);
            $next = $this->store()->findById(self::TABLE, $invoiceId);

            return $next !== null ? self::toInvoice($next) : null;
        });
    }

    public function deleteInvoiceForUser(string $invoiceId, string $userId): bool
    {
        $row = $this->store()->findById(self::TABLE, $invoiceId);
        if ($row === null || (string) $row['user_id'] !== $userId) {
            return false;
        }
        $this->store()->deleteById(self::TABLE, $invoiceId);

        return true;
    }

    /** @return array<string,mixed>|null */
    public function recordPayment(string $invoiceId, string $userId, int|float $amount): ?array
    {
        if (! is_finite((float) $amount) || $amount <= 0) {
            throw new RuntimeException('invoice.invalidAmount|Invoice payment must be positive', 400);
        }

        return $this->writeInvoice(function () use ($invoiceId, $userId, $amount): ?array {
            $existing = $this->store()->findById(self::TABLE, $invoiceId);
            if ($existing === null || (string) $existing['user_id'] !== $userId) {
                return null;
            }
            $paidCents = (int) round(((float) $existing['amount_paid']) * 100.0, 0, PHP_ROUND_HALF_UP)
                + (int) round(((float) $amount) * 100.0, 0, PHP_ROUND_HALF_UP);
            $newPaid = self::money($paidCents);
            $isFullyPaid = $newPaid >= (float) $existing['total'];
            $now = self::isoNow();
            $updates = [
                'amount_paid' => $newPaid,
                'status' => $isFullyPaid ? 'paid' : 'partial',
                'updated_at' => $now,
            ];
            if ($isFullyPaid) {
                $updates['paid_at'] = $now;
            }
            $this->store()->updateById(self::TABLE, $invoiceId, $updates);
            $next = $this->store()->findById(self::TABLE, $invoiceId);

            return $next !== null ? self::toInvoice($next) : null;
        });
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:mixed}
     */
    public function dispatch(string $method, string $path, array $body = [], array $query = [], ?string $userId = null): array
    {
        $upper = strtoupper($method);
        $normalized = '/'.ltrim($path, '/');
        if ($normalized !== '/') {
            $normalized = rtrim($normalized, '/');
        }

        if ($upper === 'GET' && $normalized === '/') {
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }

            return [
                'status' => 200,
                'body' => $this->listInvoicesForUser($userId, [
                    'client_id' => isset($query['client_id']) && is_string($query['client_id']) ? $query['client_id'] : null,
                    'status' => isset($query['status']) && is_string($query['status']) ? $query['status'] : null,
                    'page' => isset($query['page']) && is_numeric($query['page']) ? (int) $query['page'] : null,
                    'limit' => isset($query['limit']) && is_numeric($query['limit']) ? (int) $query['limit'] : null,
                ]),
            ];
        }

        if ($upper === 'POST' && $normalized === '/') {
            $v = self::validateCreate($body);
            if ($v['errors'] !== []) {
                return ['status' => 400, 'body' => ['error' => 'Validation failed', 'errors' => $v['errors']]];
            }
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }
            try {
                /** @var array{client_id:string,items:list<array{description:string,quantity:int|float,unit_price:int|float}>,due_date?:?string,notes?:?string,tax_rate?:int|float,currency?:string} $createData */
                $createData = $v['data'];

                return ['status' => 201, 'body' => $this->createInvoiceForUser($userId, $createData)];
            } catch (RuntimeException $e) {
                return $this->domainError($e);
            }
        }

        if ($upper === 'POST' && preg_match('#^/([^/]+)/payment$#', $normalized, $m) === 1) {
            $amount = $body['amount'] ?? null;
            if ((! is_int($amount) && ! is_float($amount)) || ! is_finite((float) $amount) || $amount <= 0 || $amount > self::MAX_AMOUNT) {
                return ['status' => 400, 'body' => ['error' => 'Validation failed', 'errors' => [['field' => 'amount', 'message' => 'Invalid amount', 'code' => 'too_small']]]];
            }
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }
            try {
                $inv = $this->recordPayment(rawurldecode($m[1]), $userId, $amount);

                return $inv !== null ? ['status' => 200, 'body' => $inv] : $this->notFound();
            } catch (RuntimeException $e) {
                return $this->domainError($e);
            }
        }

        if (preg_match('#^/([^/]+)$#', $normalized, $m) === 1) {
            $id = rawurldecode($m[1]);
            if ($upper === 'GET') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                $inv = $this->getInvoiceForUser($id, $userId);

                return $inv !== null ? ['status' => 200, 'body' => $inv] : $this->notFound();
            }
            if ($upper === 'PUT') {
                $v = self::validateUpdate($body);
                if ($v['errors'] !== []) {
                    return ['status' => 400, 'body' => ['error' => 'Validation failed', 'errors' => $v['errors']]];
                }
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                try {
                    $inv = $this->updateInvoiceForUser($id, $userId, $v['data']);

                    return $inv !== null ? ['status' => 200, 'body' => $inv] : $this->notFound();
                } catch (RuntimeException $e) {
                    return $this->domainError($e);
                }
            }
            if ($upper === 'DELETE') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }

                return $this->deleteInvoiceForUser($id, $userId) ? ['status' => 204, 'body' => null] : $this->notFound();
            }
        }

        return ['status' => 404, 'body' => ['error' => 'Not found.']];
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
            $request->query->all(),
            is_string($userId) && $userId !== '' ? $userId : null,
        );
        if ($result['status'] === 204) {
            return new Response('', 204);
        }

        return new JsonResponse($result['body'], $result['status']);
    }

    private function nextInvoiceNumber(string $userId): string
    {
        $year = (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y');
        $owner = ['field' => 'user_id', 'operator' => '=', 'value' => $userId];
        $seq = 1 + $this->store()->count(self::TABLE, [$owner]);
        while (true) {
            $number = sprintf('INV-%s-%04d', $year, $seq);
            $existing = $this->store()->findMany(self::TABLE, [
                'where' => [$owner, ['field' => 'number', 'operator' => '=', 'value' => $number]],
                'limit' => 1,
            ]);
            if ($existing === []) {
                return $number;
            }
            $seq++;
        }
    }

    /**
     * @template T
     *
     * @param  callable():T  $work
     * @return T
     */
    private function writeInvoice(callable $work): mixed
    {
        if (! $this->database->hasPool()) {
            return $work();
        }

        return $this->database->transaction(static fn (): mixed => $work());
    }

    /** @return array{status:int,body:array{error:string}} */
    private function unauthorized(): array
    {
        return ['status' => 401, 'body' => ['error' => $this->i18n->t('resource.error.unauthorized', null, ['defaultValue' => 'Unauthorized.'])]];
    }

    /** @return array{status:int,body:array{error:string}} */
    private function notFound(): array
    {
        return ['status' => 404, 'body' => ['error' => $this->i18n->t('invoice.notFound', null, ['defaultValue' => 'Invoice not found'])]];
    }

    /** @return array{status:int,body:array{error:string,errorKey?:string}} */
    private function domainError(RuntimeException $e): array
    {
        if ($e->getCode() === 400 && str_contains($e->getMessage(), '|')) {
            [$key, $msg] = explode('|', $e->getMessage(), 2);

            return ['status' => 400, 'body' => ['error' => $msg, 'errorKey' => $key]];
        }
        throw $e;
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateCreate(array $body): array
    {
        $errors = [];
        $data = [];
        $clientId = $body['client_id'] ?? null;
        if (! is_string($clientId) || $clientId === '' || mb_strlen($clientId, 'UTF-8') > 255) {
            $errors[] = ['field' => 'client_id', 'message' => 'Invalid client_id', 'code' => 'invalid_type'];
        } else {
            $data['client_id'] = $clientId;
        }
        $items = $body['items'] ?? null;
        if (! is_array($items) || ! array_is_list($items) || $items === []) {
            $errors[] = ['field' => 'items', 'message' => 'At least one item is required', 'code' => 'too_small'];
        } else {
            $validItems = self::validateLineItems($items, $errors);
            $data['items'] = $validItems;
        }
        self::validateOptionalFields($body, $data, $errors);

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateUpdate(array $body): array
    {
        $errors = [];
        $data = [];
        if (array_key_exists('items', $body)) {
            if (! is_array($body['items']) || ! array_is_list($body['items'])) {
                $errors[] = ['field' => 'items', 'message' => 'Invalid items', 'code' => 'invalid_type'];
            } else {
                $data['items'] = self::validateLineItems($body['items'], $errors);
            }
        }
        if (array_key_exists('status', $body)) {
            if (! is_string($body['status']) || ! in_array($body['status'], self::INVOICE_STATUSES, true)) {
                $errors[] = ['field' => 'status', 'message' => 'Invalid status', 'code' => 'invalid_value'];
            } else {
                $data['status'] = $body['status'];
            }
        }
        self::validateOptionalFields($body, $data, $errors);

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @param  list<mixed>  $items
     * @param  list<array{field:string,message:string,code:string}>  $errors
     * @return list<array{description:string,quantity:int|float,unit_price:int|float}>
     */
    private static function validateLineItems(array $items, array &$errors): array
    {
        $valid = [];
        foreach ($items as $idx => $item) {
            if (! is_array($item)) {
                $errors[] = ['field' => "items.{$idx}", 'message' => 'Invalid line item', 'code' => 'invalid_type'];

                continue;
            }
            $desc = $item['description'] ?? null;
            $qty = $item['quantity'] ?? null;
            $price = $item['unit_price'] ?? null;
            $ok = true;
            if (! is_string($desc) || $desc === '') {
                $errors[] = ['field' => "items.{$idx}.description", 'message' => 'Invalid description', 'code' => 'invalid_type'];
                $ok = false;
            }
            if ((! is_int($qty) && ! is_float($qty)) || ! is_finite((float) $qty) || $qty <= 0 || $qty > self::MAX_AMOUNT) {
                $errors[] = ['field' => "items.{$idx}.quantity", 'message' => 'Invalid quantity', 'code' => 'too_small'];
                $ok = false;
            }
            if ((! is_int($price) && ! is_float($price)) || ! is_finite((float) $price) || $price < 0 || $price > self::MAX_AMOUNT) {
                $errors[] = ['field' => "items.{$idx}.unit_price", 'message' => 'Invalid unit_price', 'code' => 'too_small'];
                $ok = false;
            }
            if ($ok) {
                /** @var string $desc */
                /** @var int|float $qty */
                /** @var int|float $price */
                $valid[] = ['description' => $desc, 'quantity' => $qty, 'unit_price' => $price];
            }
        }

        return $valid;
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $data
     * @param  list<array{field:string,message:string,code:string}>  $errors
     */
    private static function validateOptionalFields(array $body, array &$data, array &$errors): void
    {
        if (array_key_exists('due_date', $body)) {
            if (! is_string($body['due_date'])) {
                $errors[] = ['field' => 'due_date', 'message' => 'Invalid due_date', 'code' => 'invalid_type'];
            } else {
                $data['due_date'] = $body['due_date'];
            }
        }
        if (array_key_exists('notes', $body)) {
            if (! is_string($body['notes'])) {
                $errors[] = ['field' => 'notes', 'message' => 'Invalid notes', 'code' => 'invalid_type'];
            } else {
                $data['notes'] = $body['notes'];
            }
        }
        if (array_key_exists('tax_rate', $body)) {
            $tr = $body['tax_rate'];
            if ((! is_int($tr) && ! is_float($tr)) || ! is_finite((float) $tr) || $tr < 0 || $tr > 100) {
                $errors[] = ['field' => 'tax_rate', 'message' => 'Invalid tax_rate', 'code' => 'too_big'];
            } else {
                $data['tax_rate'] = $tr;
            }
        }
        if (array_key_exists('currency', $body)) {
            $cur = $body['currency'];
            if (! is_string($cur) || strlen($cur) < 3 || strlen($cur) > 8) {
                $errors[] = ['field' => 'currency', 'message' => 'Invalid currency', 'code' => 'invalid_type'];
            } else {
                $data['currency'] = $cur;
            }
        }
    }

    private static function validateDueDate(?string $value): ?string
    {
        if ($value === null) {
            return null;
        }
        $day = substr($value, 0, 10);
        if (preg_match('/^(\d{4})-(\d{2})-(\d{2})$/', $day, $m) !== 1 || str_starts_with($day, '0000-') || ! checkdate((int) $m[2], (int) $m[3], (int) $m[1])) {
            throw new RuntimeException('invoice.invalidDueDate|Invoice due date is invalid', 400);
        }

        return $day;
    }

    private static function money(int $cents): int|float
    {
        if ($cents > self::MAX_CENTS) {
            throw new RuntimeException('invoice.invalidAmount|Invoice amount exceeds the supported range', 400);
        }

        return self::cleanNum($cents / 100.0);
    }

    private static function cleanNum(float $val): int|float
    {
        return floor($val) === $val ? (int) $val : round($val, 2);
    }

    private static function toDateString(mixed $value): ?string
    {
        if (! is_string($value) || $value === '') {
            return null;
        }

        return strlen($value) >= 10 ? substr($value, 0, 10) : $value;
    }

    private static function positivePage(?int $value, int $fallback): int
    {
        if ($value === null || $value === 0) {
            return $fallback;
        }

        return min(2_147_483_647, max(1, $value));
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
