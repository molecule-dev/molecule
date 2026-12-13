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
 * Polymorphic review resource with 1-5 star ratings, aggregate statistics,
 * and idempotent helpfulness voting (`@molecule/api-resource-review`).
 */
final class ReviewResource
{
    public const string TABLE = 'reviews';

    public const string HELPFUL_TABLE = 'review_helpful';

    private const int MAX_LIST_LIMIT = 500;

    /** @var list<string> */
    private const array VALID_SORT_FIELDS = ['createdAt', 'rating', 'helpful'];

    /** @var list<string> */
    private const array VALID_SORT_DIRECTIONS = ['asc', 'desc'];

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

        return [
            <<<SQL
            CREATE TABLE IF NOT EXISTS "reviews" (
              "id" {$uuid},
              "resourceType" VARCHAR(255) NOT NULL,
              "resourceId" VARCHAR(255) NOT NULL,
              "userId" TEXT NOT NULL,
              "rating" INTEGER NOT NULL CHECK ("rating" >= 1 AND "rating" <= 5),
              "title" VARCHAR(200) NOT NULL,
              "body" TEXT NOT NULL,
              "helpful" INTEGER NOT NULL DEFAULT 0 CHECK ("helpful" >= 0),
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              "updatedAt" {$ts} NOT NULL DEFAULT {$now},
              UNIQUE ("resourceType", "resourceId", "userId")
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_reviews_user" ON "reviews" ("userId")',
            'CREATE INDEX IF NOT EXISTS "idx_reviews_rating" ON "reviews" ("resourceType", "resourceId", "rating")',
            <<<SQL
            CREATE TABLE IF NOT EXISTS "review_helpful" (
              "reviewId" TEXT NOT NULL REFERENCES "reviews"("id") ON DELETE CASCADE,
              "userId" TEXT NOT NULL,
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              PRIMARY KEY ("reviewId", "userId")
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_review_helpful_user" ON "review_helpful" ("userId")',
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

    /**
     * @param  array{rating:int,title:string,body:string}  $data
     * @return array<string,mixed>
     */
    public function createReview(string $resourceType, string $resourceId, string $userId, array $data): array
    {
        $result = $this->database->getStore()->create(self::TABLE, [
            'resourceType' => $resourceType,
            'resourceId' => $resourceId,
            'userId' => $userId,
            'rating' => $data['rating'],
            'title' => $data['title'],
            'body' => $data['body'],
            'helpful' => 0,
        ]);
        /** @var array<string,mixed> $row */
        $row = $result['data'];

        return self::normalizeRow($row);
    }

    /**
     * @param  array{limit?:int,offset?:int,sortBy?:string,sortDirection?:string}  $options
     * @return array{data:list<array<string,mixed>>,total:int,limit:int,offset:int}
     */
    public function getReviewsByResource(string $resourceType, string $resourceId, array $options = []): array
    {
        $limit = $options['limit'] ?? 20;
        $offset = $options['offset'] ?? 0;
        $sortBy = $options['sortBy'] ?? 'createdAt';
        $sortDirection = $options['sortDirection'] ?? 'desc';

        $where = [
            ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
            ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
        ];

        $store = $this->database->getStore();
        $rows = $store->findMany(self::TABLE, [
            'where' => $where,
            'orderBy' => [['field' => $sortBy, 'direction' => $sortDirection]],
            'limit' => $limit,
            'offset' => $offset,
        ]);
        $total = $store->count(self::TABLE, $where);

        return [
            'data' => array_map(self::normalizeRow(...), $rows),
            'total' => $total,
            'limit' => $limit,
            'offset' => $offset,
        ];
    }

    /** @return array<string,mixed>|null */
    public function getReviewById(string $reviewId): ?array
    {
        $row = $this->database->getStore()->findById(self::TABLE, $reviewId);

        return $row !== null ? self::normalizeRow($row) : null;
    }

    /**
     * @param  array{rating?:int,title?:string,body?:string}  $data
     * @return array<string,mixed>|null
     */
    public function updateReview(string $reviewId, string $userId, array $data): ?array
    {
        $store = $this->database->getStore();
        $existing = $store->findById(self::TABLE, $reviewId);
        if ($existing === null || $existing['userId'] !== $userId) {
            return null;
        }

        $updates = ['updatedAt' => self::isoNow()];
        if (array_key_exists('rating', $data)) {
            $updates['rating'] = $data['rating'];
        }
        if (array_key_exists('title', $data)) {
            $updates['title'] = $data['title'];
        }
        if (array_key_exists('body', $data)) {
            $updates['body'] = $data['body'];
        }

        $result = $store->updateById(self::TABLE, $reviewId, $updates);

        return is_array($result['data'] ?? null) ? self::normalizeRow($result['data']) : null;
    }

    public function deleteReview(string $reviewId, string $userId): bool
    {
        $store = $this->database->getStore();
        $existing = $store->findById(self::TABLE, $reviewId);
        if ($existing === null || $existing['userId'] !== $userId) {
            return false;
        }
        $store->deleteById(self::TABLE, $reviewId);

        return true;
    }

    /** @return array{average:int|float,count:int,distribution:array<int,int>} */
    public function getAverageRating(string $resourceType, string $resourceId): array
    {
        $reviews = $this->database->getStore()->findMany(self::TABLE, [
            'where' => [
                ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
                ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
            ],
        ]);

        $distribution = [1 => 0, 2 => 0, 3 => 0, 4 => 0, 5 => 0];
        if ($reviews === []) {
            return ['average' => 0, 'count' => 0, 'distribution' => $distribution];
        }

        $sum = 0;
        foreach ($reviews as $review) {
            $rating = (int) $review['rating'];
            $sum += $rating;
            $distribution[$rating] = ($distribution[$rating] ?? 0) + 1;
        }

        $avg = round(($sum / count($reviews)) * 10) / 10;
        $average = floor($avg) === $avg ? (int) $avg : $avg;

        return [
            'average' => $average,
            'count' => count($reviews),
            'distribution' => $distribution,
        ];
    }

    public function markHelpful(string $reviewId, string $userId): void
    {
        $store = $this->database->getStore();
        $review = $store->findById(self::TABLE, $reviewId);
        if ($review === null) {
            return;
        }

        $existing = $store->findOne(self::HELPFUL_TABLE, [
            ['field' => 'reviewId', 'operator' => '=', 'value' => $reviewId],
            ['field' => 'userId', 'operator' => '=', 'value' => $userId],
        ]);
        if ($existing !== null) {
            return;
        }

        $store->create(self::HELPFUL_TABLE, [
            'reviewId' => $reviewId,
            'userId' => $userId,
        ]);
        $store->updateById(self::TABLE, $reviewId, [
            'helpful' => ((int) $review['helpful']) + 1,
        ]);
    }

    /**
     * Dispatch an HTTP request against the review routes.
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

        if (preg_match('#^/reviews/([^/]+)/helpful$#', $cleanPath, $m) === 1 && $upper === 'POST') {
            return $this->handleHelpful($m[1], $session);
        }
        if (preg_match('#^/reviews/([^/]+)$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'GET' => $this->handleRead($m[1]),
                'PUT' => $this->handleUpdate($m[1], $body, $session),
                'DELETE' => $this->handleDelete($m[1], $session),
                default => $this->error(404, 'resource.error.notFound', 'Not found.'),
            };
        }
        if (preg_match('#^/([^/]+)/([^/]+)/reviews/rating$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->handleRating($m[1], $m[2]);
        }
        if (preg_match('#^/([^/]+)/([^/]+)/reviews$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'POST' => $this->handleCreate($m[1], $m[2], $body, $session),
                'GET' => $this->handleList($m[1], $m[2], $query),
                default => $this->error(404, 'resource.error.notFound', 'Not found.'),
            };
        }

        return $this->error(404, 'resource.error.notFound', 'Not found.');
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleCreate(string $resourceType, string $resourceId, array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if ($resourceType === '' || $resourceId === '') {
            return $this->error(400, 'review.error.missingResource', 'Resource type and ID are required');
        }

        $validation = self::validateInput($body, true);
        if ($validation['errors'] !== []) {
            return [
                'status' => 400,
                'body' => [
                    'error' => implode(', ', $validation['errors']),
                    'errorKey' => 'review.error.validationFailed',
                ],
            ];
        }

        try {
            /** @var array{rating:int,title:string,body:string} $parsed */
            $parsed = $validation['data'];

            return ['status' => 201, 'body' => $this->createReview($resourceType, $resourceId, $userId, $parsed)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to create review', [
                'resourceType' => $resourceType,
                'resourceId' => $resourceId,
                'userId' => $userId,
                'error' => $error,
            ]);

            return $this->error(500, 'review.error.createFailed', 'Failed to create review');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleList(string $resourceType, string $resourceId, array $query): array
    {
        if ($resourceType === '' || $resourceId === '') {
            return $this->error(400, 'review.error.missingResource', 'Resource type and ID are required');
        }

        $rawLimit = isset($query['limit']) && is_scalar($query['limit']) ? (int) $query['limit'] : 0;
        $limit = min(self::MAX_LIST_LIMIT, max(1, $rawLimit !== 0 ? $rawLimit : 20));
        $offset = isset($query['offset']) && is_scalar($query['offset']) ? max(0, (int) $query['offset']) : 0;

        $options = ['limit' => $limit, 'offset' => $offset];
        if (isset($query['sortBy']) && is_string($query['sortBy']) && in_array($query['sortBy'], self::VALID_SORT_FIELDS, true)) {
            $options['sortBy'] = $query['sortBy'];
        }
        if (isset($query['sortDirection']) && is_string($query['sortDirection']) && in_array($query['sortDirection'], self::VALID_SORT_DIRECTIONS, true)) {
            $options['sortDirection'] = $query['sortDirection'];
        }

        try {
            return ['status' => 200, 'body' => $this->getReviewsByResource($resourceType, $resourceId, $options)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list reviews', ['resourceType' => $resourceType, 'resourceId' => $resourceId, 'error' => $error]);

            return $this->error(500, 'review.error.listFailed', 'Failed to list reviews');
        }
    }

    /** @return array{status:int,body:array<string,mixed>} */
    private function handleRating(string $resourceType, string $resourceId): array
    {
        if ($resourceType === '' || $resourceId === '') {
            return $this->error(400, 'review.error.missingResource', 'Resource type and ID are required');
        }

        try {
            return ['status' => 200, 'body' => $this->getAverageRating($resourceType, $resourceId)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to get average rating', ['resourceType' => $resourceType, 'resourceId' => $resourceId, 'error' => $error]);

            return $this->error(500, 'review.error.ratingFailed', 'Failed to get rating statistics');
        }
    }

    /** @return array{status:int,body:array<string,mixed>} */
    private function handleRead(string $reviewId): array
    {
        if ($reviewId === '') {
            return $this->error(400, 'review.error.missingId', 'Review ID is required');
        }

        try {
            $review = $this->getReviewById($reviewId);
            if ($review === null) {
                return $this->error(404, 'resource.error.notFound', 'Not found.');
            }

            return ['status' => 200, 'body' => $review];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to read review', ['reviewId' => $reviewId, 'error' => $error]);

            return $this->error(500, 'review.error.readFailed', 'Failed to read review');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleUpdate(string $reviewId, array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if ($reviewId === '') {
            return $this->error(400, 'review.error.missingId', 'Review ID is required');
        }

        $validation = self::validateInput($body, false);
        if ($validation['errors'] !== []) {
            return [
                'status' => 400,
                'body' => [
                    'error' => implode(', ', $validation['errors']),
                    'errorKey' => 'review.error.validationFailed',
                ],
            ];
        }

        try {
            /** @var array{rating?:int,title?:string,body?:string} $parsed */
            $parsed = $validation['data'];
            $review = $this->updateReview($reviewId, $userId, $parsed);
            if ($review === null) {
                return $this->error(404, 'resource.error.notFound', 'Not found.');
            }

            return ['status' => 200, 'body' => $review];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to update review', ['reviewId' => $reviewId, 'userId' => $userId, 'error' => $error]);

            return $this->error(500, 'review.error.updateFailed', 'Failed to update review');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleDelete(string $reviewId, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if ($reviewId === '') {
            return $this->error(400, 'review.error.missingId', 'Review ID is required');
        }

        try {
            if (! $this->deleteReview($reviewId, $userId)) {
                return $this->error(404, 'resource.error.notFound', 'Not found.');
            }

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to delete review', ['reviewId' => $reviewId, 'userId' => $userId, 'error' => $error]);

            return $this->error(500, 'review.error.deleteFailed', 'Failed to delete review');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleHelpful(string $reviewId, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if ($reviewId === '') {
            return $this->error(400, 'review.error.missingId', 'Review ID is required');
        }

        try {
            $this->markHelpful($reviewId, $userId);

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to mark review helpful', ['reviewId' => $reviewId, 'userId' => $userId, 'error' => $error]);

            return $this->error(500, 'review.error.helpfulFailed', 'Failed to mark review as helpful');
        }
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array{data:array<string,mixed>,errors:list<string>}
     */
    private static function validateInput(array $input, bool $required): array
    {
        $errors = [];
        $data = [];

        if ($required || array_key_exists('rating', $input)) {
            $rating = $input['rating'] ?? null;
            if (! is_int($rating)) {
                $errors[] = 'rating: Expected integer between 1 and 5';
            } elseif ($rating < 1 || $rating > 5) {
                $errors[] = 'rating: Number must be between 1 and 5';
            } else {
                $data['rating'] = $rating;
            }
        }

        if ($required || array_key_exists('title', $input)) {
            $title = $input['title'] ?? null;
            if (! is_string($title)) {
                $errors[] = 'title: Expected string';
            } elseif (mb_strlen($title) < 1 || mb_strlen($title) > 200) {
                $errors[] = 'title: String must be between 1 and 200 characters';
            } else {
                $data['title'] = $title;
            }
        }

        if ($required || array_key_exists('body', $input)) {
            $body = $input['body'] ?? null;
            if (! is_string($body)) {
                $errors[] = 'body: Expected string';
            } elseif (mb_strlen($body) < 1 || mb_strlen($body) > 10_000) {
                $errors[] = 'body: String must be between 1 and 10000 characters';
            } else {
                $data['body'] = $body;
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeRow(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'resourceType' => (string) $row['resourceType'],
            'resourceId' => (string) $row['resourceId'],
            'userId' => (string) $row['userId'],
            'rating' => (int) $row['rating'],
            'title' => (string) $row['title'],
            'body' => (string) $row['body'],
            'helpful' => (int) $row['helpful'],
            'createdAt' => (string) $row['createdAt'],
            'updatedAt' => (string) $row['updatedAt'],
        ];
    }

    /** @param array<string,mixed>|null $session */
    private static function sessionUserId(?array $session): ?string
    {
        $id = $session['userId'] ?? null;

        return is_string($id) && $id !== '' ? $id : null;
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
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
