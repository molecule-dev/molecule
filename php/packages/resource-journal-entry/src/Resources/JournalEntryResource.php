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
 * Owner-scoped private journal entries with optional at-rest encryption, mood linkage, write streaks, and export (`@molecule/api-resource-journal-entry`).
 */
final readonly class JournalEntryResource
{
    public const string TABLE = 'journal_entries';

    public const string MOOD_TABLE = 'mood_entries';

    /** @var array<string,int> */
    public const array SCORE_BY_LEVEL = [
        'radiant' => 5,
        'good' => 4,
        'neutral' => 3,
        'low' => 2,
        'struggling' => 1,
    ];

    /** @var list<string> */
    public const array MOOD_VALUES = ['radiant', 'good', 'neutral', 'low', 'struggling'];

    /** @var list<string> */
    public const array EXPORT_FORMATS = ['json', 'csv', 'txt'];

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
CREATE TABLE IF NOT EXISTS "journal_entries" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "user_id" TEXT NOT NULL,
  "written_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "title" TEXT,
  "body" TEXT,
  "body_encrypted" TEXT,
  "body_iv" TEXT,
  "mood_id" TEXT,
  "prompt_id" TEXT,
  "activity_ids" TEXT NOT NULL DEFAULT '[]',
  "tags" TEXT NOT NULL DEFAULT '[]',
  "word_count" INTEGER NOT NULL DEFAULT 0 CHECK ("word_count" >= 0),
  "ai_summary" TEXT,
  "ai_themes" TEXT,
  "is_private" INTEGER NOT NULL DEFAULT 1,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT
);
CREATE INDEX IF NOT EXISTS "idx_journal_entries_user_written" ON "journal_entries" ("user_id", "written_at" DESC);

CREATE TABLE IF NOT EXISTS "mood_entries" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "user_id" TEXT NOT NULL,
  "recorded_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "score" INTEGER NOT NULL CHECK ("score" BETWEEN 1 AND 5),
  "energy" INTEGER,
  "anxiety" INTEGER,
  "label" TEXT,
  "activities" TEXT NOT NULL DEFAULT '[]',
  "notes" TEXT,
  "journal_entry_id" TEXT,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "idx_mood_entries_user_recorded" ON "mood_entries" ("user_id", "recorded_at" DESC);
SQL;
    }

    public static function installSchema(PDO|Connection $db): void
    {
        $pdo = $db instanceof Connection ? $db->getPdo() : $db;
        foreach (array_filter(array_map('trim', explode(';', self::schemaSql()))) as $statement) {
            $pdo->exec($statement);
        }
    }

    public static function levelByScore(int|float|null $score): string
    {
        $n = max(1, min(5, (int) round((float) ($score ?? 3))));
        $levels = ['struggling', 'low', 'neutral', 'good', 'radiant'];

        return $levels[$n - 1];
    }

    public static function normalizeScore(int|float|null $score): float
    {
        if ($score === null) {
            return 0.5;
        }

        return max(0.0, min(1.0, ((float) $score - 1.0) / 4.0));
    }

    /** @param array<string,mixed> $row */
    public function decryptIfNeeded(array $row): string
    {
        $encrypted = $row['body_encrypted'] ?? null;
        if (is_string($encrypted) && $encrypted !== '') {
            $enc = $this->bonds->get('encryption');
            if (is_object($enc) && is_callable([$enc, 'decrypt'])) {
                try {
                    /** @var string $plain */
                    $plain = $enc->decrypt($encrypted, (string) $row['user_id']);

                    return $plain;
                } catch (Throwable) {
                    // Fallback to plaintext column.
                }
            }
        }

        return is_string($row['body'] ?? null) ? $row['body'] : '';
    }

    /**
     * @param  array<string,mixed>  $entry
     * @return array<string,mixed>
     */
    public function shapeEntry(array $entry, string $body): array
    {
        return [
            'id' => (string) $entry['id'],
            'date' => self::toIso($entry['written_at'] ?? null),
            'title' => is_string($entry['title'] ?? null) ? $entry['title'] : '',
            'preview' => self::previewText($body),
            'body' => $body,
            'mood' => $this->moodLevelForEntry($entry),
            'tags' => self::toStringList($entry['tags'] ?? null),
            'word_count' => (int) ($entry['word_count'] ?? 0),
            'ai_summary' => is_string($entry['ai_summary'] ?? null) ? $entry['ai_summary'] : null,
            'ai_themes' => self::toStringList($entry['ai_themes'] ?? null),
            'prompt' => is_string($entry['prompt_id'] ?? null) ? $entry['prompt_id'] : null,
        ];
    }

    /** @return list<array<string,mixed>> */
    public function listEntriesForOwner(string $userId, int $limit = 100): array
    {
        $rows = $this->store()->findMany(self::TABLE, [
            'where' => [['field' => 'user_id', 'operator' => '=', 'value' => $userId]],
            'orderBy' => [['field' => 'written_at', 'direction' => 'desc']],
            'limit' => $limit,
        ]);
        $out = [];
        foreach ($rows as $row) {
            $out[] = $this->shapeEntry($row, $this->decryptIfNeeded($row));
        }

        return $out;
    }

    /** @return array<string,mixed>|null */
    public function getEntryForOwner(string $userId, string $id): ?array
    {
        $row = $this->store()->findById(self::TABLE, $id);
        if ($row === null || (string) $row['user_id'] !== $userId) {
            return null;
        }

        return $this->shapeEntry($row, $this->decryptIfNeeded($row));
    }

    /**
     * @param  array{mood?:?string,title?:?string,body:string,tags?:list<string>,prompt_id?:?string,written_at?:?string}  $input
     * @return array<string,mixed>|null
     */
    public function createEntryForOwner(string $userId, array $input): ?array
    {
        $store = $this->store();
        $moodId = null;
        $now = self::isoNow();

        if (isset($input['mood']) && isset(self::SCORE_BY_LEVEL[$input['mood']])) {
            $mood = $input['mood'];
            $score = self::SCORE_BY_LEVEL[$mood];
            $todayDt = (new DateTimeImmutable('now', new DateTimeZone('UTC')))->setTime(0, 0, 0, 0);
            $dayStart = $todayDt->format('Y-m-d\TH:i:s.v\Z');
            $dayEnd = $todayDt->modify('+1 day')->format('Y-m-d\TH:i:s.v\Z');
            $existing = $store->findMany(self::MOOD_TABLE, [
                'select' => ['id'],
                'where' => [
                    ['field' => 'user_id', 'operator' => '=', 'value' => $userId],
                    ['field' => 'recorded_at', 'operator' => '>=', 'value' => $dayStart],
                    ['field' => 'recorded_at', 'operator' => '<', 'value' => $dayEnd],
                ],
                'orderBy' => [['field' => 'recorded_at', 'direction' => 'desc']],
                'limit' => 1,
            ]);
            if ($existing !== []) {
                $moodId = (string) $existing[0]['id'];
                $store->updateById(self::MOOD_TABLE, $moodId, ['score' => $score, 'label' => $mood]);
            } else {
                $createdMood = $store->create(self::MOOD_TABLE, [
                    'user_id' => $userId,
                    'score' => $score,
                    'label' => $mood,
                    'activities' => '[]',
                    'recorded_at' => $now,
                    'created_at' => $now,
                ]);
                $moodId = isset($createdMood['data']['id']) ? (string) $createdMood['data']['id'] : null;
            }
        }

        $writtenAt = isset($input['written_at']) && $input['written_at'] !== '' ? self::toIso($input['written_at']) : $now;
        $wordCount = self::countWords($input['body']);
        $bodyEncrypted = $this->encryptIfBonded($input['body'], $userId);

        $result = $store->create(self::TABLE, [
            'user_id' => $userId,
            'title' => $input['title'] ?? null,
            'body' => $input['body'],
            'body_encrypted' => $bodyEncrypted,
            'body_iv' => null,
            'mood_id' => $moodId,
            'prompt_id' => $input['prompt_id'] ?? null,
            'activity_ids' => '[]',
            'tags' => json_encode($input['tags'] ?? [], JSON_THROW_ON_ERROR),
            'word_count' => $wordCount,
            'ai_summary' => null,
            'ai_themes' => null,
            'is_private' => true,
            'written_at' => $writtenAt,
            'created_at' => $now,
        ]);
        $entryId = isset($result['data']['id']) ? (string) $result['data']['id'] : null;
        if ($moodId !== null && $entryId !== null) {
            $store->updateById(self::MOOD_TABLE, $moodId, ['journal_entry_id' => $entryId]);
        }
        if ($entryId === null) {
            return null;
        }
        $full = $store->findById(self::TABLE, $entryId);

        return $full !== null ? $this->shapeEntry($full, $this->decryptIfNeeded($full)) : null;
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array<string,mixed>|null
     */
    public function updateEntryForOwner(string $userId, string $id, array $input): ?array
    {
        $store = $this->store();
        $existing = $store->findById(self::TABLE, $id);
        if ($existing === null || (string) $existing['user_id'] !== $userId) {
            return null;
        }
        $now = self::isoNow();
        $patch = ['updated_at' => $now];
        if (array_key_exists('title', $input)) {
            $patch['title'] = $input['title'];
        }
        if (array_key_exists('body', $input) && is_string($input['body'])) {
            $patch['body'] = $input['body'];
            $patch['word_count'] = self::countWords($input['body']);
            $enc = $this->encryptIfBonded($input['body'], $userId);
            if ($enc !== null) {
                $patch['body_encrypted'] = $enc;
            }
        }
        if (array_key_exists('tags', $input) && is_array($input['tags'])) {
            $patch['tags'] = json_encode(array_values($input['tags']), JSON_THROW_ON_ERROR);
        }
        if (isset($input['mood']) && is_string($input['mood']) && isset(self::SCORE_BY_LEVEL[$input['mood']])) {
            $score = self::SCORE_BY_LEVEL[$input['mood']];
            if (isset($existing['mood_id']) && is_string($existing['mood_id']) && $existing['mood_id'] !== '') {
                $store->updateById(self::MOOD_TABLE, $existing['mood_id'], ['score' => $score, 'label' => $input['mood']]);
            } else {
                $created = $store->create(self::MOOD_TABLE, [
                    'user_id' => $userId,
                    'score' => $score,
                    'label' => $input['mood'],
                    'activities' => '[]',
                    'recorded_at' => $now,
                    'created_at' => $now,
                    'journal_entry_id' => $id,
                ]);
                $patch['mood_id'] = $created['data']['id'] ?? null;
            }
        }
        $store->updateById(self::TABLE, $id, $patch);
        $updated = $store->findById(self::TABLE, $id);

        return $updated !== null ? $this->shapeEntry($updated, $this->decryptIfNeeded($updated)) : null;
    }

    public function deleteEntryForOwner(string $userId, string $id): bool
    {
        $existing = $this->store()->findById(self::TABLE, $id);
        if ($existing === null || (string) $existing['user_id'] !== $userId) {
            return false;
        }
        $this->store()->deleteById(self::TABLE, $id);

        return true;
    }

    public function computeStreak(string $userId): int
    {
        $today = (new DateTimeImmutable('now', new DateTimeZone('UTC')))->setTime(0, 0, 0, 0);
        $from = $today->modify('-364 days')->format('Y-m-d\TH:i:s.v\Z');
        $to = $today->modify('+1 day')->format('Y-m-d\TH:i:s.v\Z');

        $rows = $this->store()->findMany(self::TABLE, [
            'select' => ['written_at'],
            'where' => [
                ['field' => 'user_id', 'operator' => '=', 'value' => $userId],
                ['field' => 'written_at', 'operator' => '>=', 'value' => $from],
                ['field' => 'written_at', 'operator' => '<', 'value' => $to],
            ],
        ]);
        $days = [];
        foreach ($rows as $row) {
            $days[substr(self::toIso($row['written_at'] ?? null), 0, 10)] = true;
        }
        $streak = 0;
        for ($i = 0; $i < 365; $i++) {
            $day = $today->modify("-{$i} days")->format('Y-m-d');
            if (isset($days[$day])) {
                $streak++;
            } elseif ($i > 0) {
                break;
            }
        }

        return $streak;
    }

    /** @return list<array{id:string,date:string,title:string,mood:string,tags:list<string>,word_count:int,body:string}> */
    public function exportEntries(string $userId, int $max = 10_000): array
    {
        $entries = $this->store()->findMany(self::TABLE, [
            'where' => [['field' => 'user_id', 'operator' => '=', 'value' => $userId]],
            'orderBy' => [['field' => 'written_at', 'direction' => 'desc']],
            'limit' => $max,
        ]);
        $out = [];
        foreach ($entries as $entry) {
            $out[] = [
                'id' => (string) $entry['id'],
                'date' => self::toIso($entry['written_at'] ?? null),
                'title' => is_string($entry['title'] ?? null) ? $entry['title'] : '',
                'mood' => $this->moodLevelForEntry($entry),
                'tags' => self::toStringList($entry['tags'] ?? null),
                'word_count' => (int) ($entry['word_count'] ?? 0),
                'body' => $this->decryptIfNeeded($entry),
            ];
        }

        return $out;
    }

    /**
     * @param  list<array{id:string,date:string,title:string,mood:string,tags:list<string>,word_count:int,body:string}>  $records
     * @return array{contentType:string,body:string}
     */
    public static function formatExport(array $records, string $format): array
    {
        if ($format === 'json') {
            return [
                'contentType' => 'application/json; charset=utf-8',
                'body' => json_encode(['exported_at' => self::isoNow(), 'records' => $records], JSON_THROW_ON_ERROR | JSON_PRETTY_PRINT),
            ];
        }
        if ($format === 'csv') {
            $lines = ['id,date,title,mood,tags,word_count,body'];
            foreach ($records as $r) {
                $cells = [
                    $r['id'],
                    $r['date'],
                    $r['title'],
                    $r['mood'],
                    implode('|', $r['tags']),
                    (string) $r['word_count'],
                    $r['body'],
                ];
                $lines[] = implode(',', array_map(self::csvEscape(...), $cells));
            }

            return ['contentType' => 'text/csv; charset=utf-8', 'body' => implode("\n", $lines)];
        }

        $out = ['Journal export — '.self::isoNow(), ''];
        foreach ($records as $r) {
            $out[] = '# '.$r['date'].'  •  '.strtoupper($r['mood']);
            if ($r['title'] !== '') {
                $out[] = '## '.$r['title'];
            }
            $out[] = '';
            $out[] = $r['body'];
            if ($r['tags'] !== []) {
                $out[] = 'Tags: '.implode(', ', $r['tags']);
            }
            $out[] = '';
            $out[] = '-----';
            $out[] = '';
        }

        return ['contentType' => 'text/plain; charset=utf-8', 'body' => implode("\n", $out)];
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:mixed,headers?:array<string,string>}
     */
    public function dispatch(string $method, string $path, array $body = [], array $query = [], ?string $userId = null): array
    {
        $upper = strtoupper($method);
        $normalized = '/'.ltrim($path, '/');
        if ($normalized !== '/') {
            $normalized = rtrim($normalized, '/');
        }

        if ($upper === 'GET' && $normalized === '/entries') {
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }
            $limit = isset($query['limit']) && is_numeric($query['limit'])
                ? max(1, min(200, (int) floor((float) $query['limit'])))
                : 100;

            return ['status' => 200, 'body' => $this->listEntriesForOwner($userId, $limit)];
        }

        if ($upper === 'POST' && $normalized === '/entries') {
            $v = self::validateBody($body, false);
            if ($v['errors'] !== []) {
                return ['status' => 400, 'body' => ['error' => 'Validation failed', 'errors' => $v['errors']]];
            }
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }
            /** @var array{mood?:?string,title?:?string,body:string,tags?:list<string>,prompt_id?:?string,written_at?:?string} $createData */
            $createData = $v['data'];
            $created = $this->createEntryForOwner($userId, $createData);
            if ($created === null) {
                return ['status' => 500, 'body' => ['error' => 'Internal server error']];
            }

            return ['status' => 201, 'body' => $created];
        }

        if ($upper === 'GET' && $normalized === '/streak') {
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }

            return ['status' => 200, 'body' => ['streak' => $this->computeStreak($userId)]];
        }

        if ($upper === 'GET' && preg_match('#^/export/([^/]+)$#', $normalized, $m) === 1) {
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }
            $format = strtolower(rawurldecode($m[1]));
            if (! in_array($format, self::EXPORT_FORMATS, true)) {
                return ['status' => 400, 'body' => ['error' => $this->i18n->t('journal.invalidExportFormat', null, ['defaultValue' => 'Unsupported export format.'])]];
            }
            $records = $this->exportEntries($userId);
            $exported = self::formatExport($records, $format);
            $stamp = substr(self::isoNow(), 0, 10);

            return [
                'status' => 200,
                'headers' => [
                    'Content-Type' => $exported['contentType'],
                    'Content-Disposition' => "attachment; filename=\"journal-{$stamp}.{$format}\"",
                ],
                'body' => $exported['body'],
            ];
        }

        if (preg_match('#^/entries/([^/]+)$#', $normalized, $m) === 1) {
            $id = rawurldecode($m[1]);
            if (! self::isUuid($id)) {
                return ['status' => 400, 'body' => ['error' => 'Validation failed', 'errors' => [['field' => 'id', 'message' => 'Invalid UUID', 'code' => 'invalid_format']]]];
            }
            if ($upper === 'GET') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                $entry = $this->getEntryForOwner($userId, $id);

                return $entry !== null ? ['status' => 200, 'body' => $entry] : $this->notFound();
            }
            if ($upper === 'PUT') {
                $v = self::validateBody($body, true);
                if ($v['errors'] !== []) {
                    return ['status' => 400, 'body' => ['error' => 'Validation failed', 'errors' => $v['errors']]];
                }
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                $updated = $this->updateEntryForOwner($userId, $id, $v['data']);

                return $updated !== null ? ['status' => 200, 'body' => $updated] : $this->notFound();
            }
            if ($upper === 'DELETE') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }

                return $this->deleteEntryForOwner($userId, $id) ? ['status' => 204, 'body' => null] : $this->notFound();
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
        if (isset($result['headers']['Content-Disposition'])) {
            return new Response((string) $result['body'], $result['status'], $result['headers']);
        }

        return new JsonResponse($result['body'], $result['status'], $result['headers'] ?? []);
    }

    private function encryptIfBonded(string $plaintext, string $userId): ?string
    {
        $enc = $this->bonds->get('encryption');
        if (is_object($enc) && is_callable([$enc, 'encrypt'])) {
            /** @var string $cipher */
            $cipher = $enc->encrypt($plaintext, $userId);

            return $cipher;
        }

        return null;
    }

    /** @param array<string,mixed> $entry */
    private function moodLevelForEntry(array $entry): string
    {
        $moodId = $entry['mood_id'] ?? null;
        if (is_string($moodId) && $moodId !== '') {
            $mood = $this->store()->findById(self::MOOD_TABLE, $moodId);
            if ($mood !== null) {
                return self::levelByScore((int) $mood['score']);
            }
        }

        return 'neutral';
    }

    /** @return array{status:int,body:array{error:string}} */
    private function unauthorized(): array
    {
        return ['status' => 401, 'body' => ['error' => $this->i18n->t('auth.unauthorized', null, ['defaultValue' => 'Unauthorized'])]];
    }

    /** @return array{status:int,body:array{error:string}} */
    private function notFound(): array
    {
        return ['status' => 404, 'body' => ['error' => $this->i18n->t('journal.notFound', null, ['defaultValue' => 'Journal entry not found'])]];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateBody(array $body, bool $partial): array
    {
        $errors = [];
        $data = [];
        if (! $partial || array_key_exists('body', $body)) {
            $content = $body['body'] ?? null;
            if (! is_string($content) || $content === '' || mb_strlen($content, 'UTF-8') > 50_000) {
                $errors[] = ['field' => 'body', 'message' => 'Invalid body', 'code' => 'invalid_type'];
            } else {
                $data['body'] = $content;
            }
        }
        if (array_key_exists('title', $body)) {
            if (! is_string($body['title']) || mb_strlen($body['title'], 'UTF-8') > 240) {
                $errors[] = ['field' => 'title', 'message' => 'Invalid title', 'code' => 'too_big'];
            } else {
                $data['title'] = $body['title'];
            }
        }
        if (array_key_exists('mood', $body)) {
            if (! is_string($body['mood']) || ! in_array($body['mood'], self::MOOD_VALUES, true)) {
                $errors[] = ['field' => 'mood', 'message' => 'Invalid mood', 'code' => 'invalid_value'];
            } else {
                $data['mood'] = $body['mood'];
            }
        }
        if (array_key_exists('tags', $body)) {
            if (! is_array($body['tags']) || ! array_is_list($body['tags']) || count($body['tags']) > 50) {
                $errors[] = ['field' => 'tags', 'message' => 'Invalid tags', 'code' => 'invalid_type'];
            } else {
                $tags = [];
                foreach ($body['tags'] as $idx => $tag) {
                    if (! is_string($tag) || $tag === '' || mb_strlen($tag, 'UTF-8') > 64) {
                        $errors[] = ['field' => "tags.{$idx}", 'message' => 'Invalid tag', 'code' => 'invalid_type'];
                    } else {
                        $tags[] = $tag;
                    }
                }
                $data['tags'] = $tags;
            }
        }
        if (array_key_exists('prompt_id', $body)) {
            if (! is_string($body['prompt_id']) || ! self::isUuid($body['prompt_id'])) {
                $errors[] = ['field' => 'prompt_id', 'message' => 'Invalid UUID', 'code' => 'invalid_format'];
            } else {
                $data['prompt_id'] = $body['prompt_id'];
            }
        }
        if (array_key_exists('written_at', $body)) {
            if (! is_string($body['written_at']) || ! self::isValidTimestamp($body['written_at'])) {
                $errors[] = ['field' => 'written_at', 'message' => 'written_at must be a valid date', 'code' => 'custom'];
            } else {
                $data['written_at'] = $body['written_at'];
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    private function store(): DataStore
    {
        return $this->database->getStore();
    }

    private static function previewText(string $body): string
    {
        $collapsed = trim(preg_replace('/\s+/u', ' ', $body) ?? $body);
        if (mb_strlen($collapsed, 'UTF-8') <= 200) {
            return $collapsed;
        }

        return mb_substr($collapsed, 0, 197, 'UTF-8').'…';
    }

    private static function countWords(string $body): int
    {
        $parts = preg_split('/\s+/u', trim($body), -1, PREG_SPLIT_NO_EMPTY);

        return is_array($parts) ? count($parts) : 0;
    }

    /** @return list<string> */
    private static function toStringList(mixed $raw): array
    {
        if (is_array($raw) && array_is_list($raw)) {
            return array_values(array_filter($raw, is_string(...)));
        }
        if (is_string($raw) && $raw !== '') {
            $decoded = json_decode($raw, true);
            if (is_array($decoded) && array_is_list($decoded)) {
                return array_values(array_filter($decoded, is_string(...)));
            }
        }

        return [];
    }

    private static function csvEscape(string $value): string
    {
        if (preg_match('/[",\n\r]/', $value) === 1) {
            return '"'.str_replace('"', '""', $value).'"';
        }

        return $value;
    }

    private static function isValidTimestamp(string $value): bool
    {
        if (trim($value) === '') {
            return false;
        }
        try {
            new DateTimeImmutable($value, new DateTimeZone('UTC'));

            return true;
        } catch (Throwable) {
            return false;
        }
    }

    private static function isUuid(string $value): bool
    {
        return preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i', $value) === 1;
    }

    private static function toIso(mixed $value): string
    {
        if (! is_string($value) || $value === '') {
            return self::isoNow();
        }
        try {
            return (new DateTimeImmutable($value, new DateTimeZone('UTC')))
                ->setTimezone(new DateTimeZone('UTC'))
                ->format('Y-m-d\TH:i:s.v\Z');
        } catch (Throwable) {
            return self::isoNow();
        }
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
