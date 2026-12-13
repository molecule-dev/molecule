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
 * Per-student assignment grades, configurable letter scales, course averages, GPAs, and transcripts (`@molecule/api-resource-grade`).
 */
final readonly class GradeResource
{
    public const string TABLE = 'grades';

    public const string GRADE_ADMIN_PERMISSION = 'grade:manage';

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
CREATE TABLE IF NOT EXISTS "grades" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "enrollmentId" TEXT NOT NULL,
  "assignmentId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "courseId" TEXT NOT NULL,
  "scorePoints" REAL NOT NULL,
  "maxPoints" REAL NOT NULL CHECK ("maxPoints" > 0),
  "letter" VARCHAR(8),
  "comment" TEXT,
  "postedAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("enrollmentId", "assignmentId"),
  CHECK ("scorePoints" >= 0 AND "scorePoints" <= "maxPoints")
);
CREATE INDEX IF NOT EXISTS "idx_grades_userId" ON "grades" ("userId");
CREATE INDEX IF NOT EXISTS "idx_grades_courseId" ON "grades" ("courseId");
CREATE INDEX IF NOT EXISTS "idx_grades_assignmentId" ON "grades" ("assignmentId");
SQL;
    }

    public static function installSchema(PDO|Connection $db): void
    {
        $pdo = $db instanceof Connection ? $db->getPdo() : $db;
        foreach (array_filter(array_map('trim', explode(';', self::schemaSql()))) as $statement) {
            $pdo->exec($statement);
        }
    }

    /** @return array{name:string,rungs:list<array{letter:string,minPercent:int|float,gpaPoints:float}>} */
    public static function defaultGradeScale(): array
    {
        return [
            'name' => 'US 4.0 plus/minus',
            'rungs' => [
                ['letter' => 'A', 'minPercent' => 93, 'gpaPoints' => 4.0],
                ['letter' => 'A-', 'minPercent' => 90, 'gpaPoints' => 3.7],
                ['letter' => 'B+', 'minPercent' => 87, 'gpaPoints' => 3.3],
                ['letter' => 'B', 'minPercent' => 83, 'gpaPoints' => 3.0],
                ['letter' => 'B-', 'minPercent' => 80, 'gpaPoints' => 2.7],
                ['letter' => 'C+', 'minPercent' => 77, 'gpaPoints' => 2.3],
                ['letter' => 'C', 'minPercent' => 73, 'gpaPoints' => 2.0],
                ['letter' => 'C-', 'minPercent' => 70, 'gpaPoints' => 1.7],
                ['letter' => 'D+', 'minPercent' => 67, 'gpaPoints' => 1.3],
                ['letter' => 'D', 'minPercent' => 60, 'gpaPoints' => 1.0],
                ['letter' => 'F', 'minPercent' => 0, 'gpaPoints' => 0.0],
            ],
        ];
    }

    /**
     * @param  array{name:string,rungs:list<array{letter:string,minPercent:int|float,gpaPoints:int|float}>}  $scale
     * @return array{letter:string,minPercent:int|float,gpaPoints:int|float}|null
     */
    public static function resolveRung(float $percent, array $scale): ?array
    {
        $rungs = $scale['rungs'];
        usort($rungs, static fn (array $a, array $b): int => $b['minPercent'] <=> $a['minPercent']);
        foreach ($rungs as $rung) {
            if ($percent >= $rung['minPercent']) {
                return $rung;
            }
        }

        return null;
    }

    /** @param array{name:string,rungs:list<array{letter:string,minPercent:int|float,gpaPoints:int|float}>} $scale */
    public static function resolveLetter(float $percent, array $scale): ?string
    {
        $rung = self::resolveRung($percent, $scale);

        return $rung !== null ? $rung['letter'] : null;
    }

    public static function toPercent(float $scorePoints, float $maxPoints): ?float
    {
        if ($maxPoints <= 0) {
            return null;
        }

        return ($scorePoints / $maxPoints) * 100.0;
    }

    /** @param array<string,mixed>|null $session */
    public function isGradeAdmin(?array $session): bool
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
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
            && (in_array('admin', $session['permissions'], true) || in_array(self::GRADE_ADMIN_PERMISSION, $session['permissions'], true))
        ) {
            return true;
        }

        $perms = $this->bonds->get('permissions');
        if (is_object($perms) && is_callable([$perms, 'can'])) {
            try {
                return (bool) $perms->can("user:{$userId}", 'manage', 'grade');
            } catch (Throwable) {
                return false;
            }
        }

        return false;
    }

    /**
     * @param  array{name:string,rungs:list<array{letter:string,minPercent:int|float,gpaPoints:int|float}>}|null  $scale
     * @return array<string,mixed>|null
     */
    public function getCourseAverage(string $enrollmentId, ?array $scale = null): ?array
    {
        $grades = $this->store()->findMany(self::TABLE, [
            'where' => [['field' => 'enrollmentId', 'operator' => '=', 'value' => $enrollmentId]],
        ]);
        if ($grades === []) {
            return null;
        }
        $earned = 0.0;
        $possible = 0.0;
        foreach ($grades as $g) {
            $earned += (float) $g['scorePoints'];
            $possible += (float) $g['maxPoints'];
        }
        $avg = $possible > 0 ? ($earned / $possible) * 100.0 : null;
        $letter = $avg !== null && $scale !== null ? self::resolveLetter($avg, $scale) : null;

        return [
            'enrollmentId' => $enrollmentId,
            'userId' => (string) $grades[0]['userId'],
            'courseId' => (string) $grades[0]['courseId'],
            'earnedPoints' => self::cleanNum($earned),
            'possiblePoints' => self::cleanNum($possible),
            'averagePercent' => $avg !== null ? self::cleanNum($avg) : null,
            'letter' => $letter,
            'gradeCount' => count($grades),
        ];
    }

    /**
     * @param  array{name:string,rungs:list<array{letter:string,minPercent:int|float,gpaPoints:int|float}>}  $scale
     * @return array{userId:string,gpa:int|float,courseCount:int}|null
     */
    public function getGpa(string $userId, array $scale): ?array
    {
        $grades = $this->store()->findMany(self::TABLE, [
            'where' => [['field' => 'userId', 'operator' => '=', 'value' => $userId]],
        ]);
        if ($grades === []) {
            return null;
        }
        $byCourse = [];
        foreach ($grades as $g) {
            $cid = (string) $g['courseId'];
            $byCourse[$cid] ??= ['earned' => 0.0, 'possible' => 0.0];
            $byCourse[$cid]['earned'] += (float) $g['scorePoints'];
            $byCourse[$cid]['possible'] += (float) $g['maxPoints'];
        }
        $totalPoints = 0.0;
        $courseCount = 0;
        foreach ($byCourse as $b) {
            if ($b['possible'] <= 0) {
                continue;
            }
            $percent = ($b['earned'] / $b['possible']) * 100.0;
            $rung = self::resolveRung($percent, $scale);
            if ($rung === null) {
                continue;
            }
            $totalPoints += (float) $rung['gpaPoints'];
            $courseCount++;
        }
        if ($courseCount === 0) {
            return null;
        }

        return [
            'userId' => $userId,
            'gpa' => self::cleanNum($totalPoints / $courseCount),
            'courseCount' => $courseCount,
        ];
    }

    /**
     * @param  array{name:string,rungs:list<array{letter:string,minPercent:int|float,gpaPoints:int|float}>}|null  $scale
     * @return array<string,mixed>|null
     */
    public function getTranscript(string $userId, ?array $scale = null): ?array
    {
        $grades = $this->store()->findMany(self::TABLE, [
            'where' => [['field' => 'userId', 'operator' => '=', 'value' => $userId]],
            'orderBy' => [['field' => 'postedAt', 'direction' => 'asc']],
        ]);
        if ($grades === []) {
            return null;
        }
        $byCourse = [];
        foreach ($grades as $g) {
            $cid = (string) $g['courseId'];
            $byCourse[$cid] ??= ['earned' => 0.0, 'possible' => 0.0, 'count' => 0, 'enrollmentId' => (string) $g['enrollmentId']];
            $byCourse[$cid]['earned'] += (float) $g['scorePoints'];
            $byCourse[$cid]['possible'] += (float) $g['maxPoints'];
            $byCourse[$cid]['count']++;
        }

        $lines = [];
        $totalGpaPoints = 0.0;
        $gpaCourseCount = 0;
        foreach ($byCourse as $cid => $b) {
            $avg = $b['possible'] > 0 ? ($b['earned'] / $b['possible']) * 100.0 : null;
            $rung = $avg !== null && $scale !== null ? self::resolveRung($avg, $scale) : null;
            $lines[] = [
                'courseId' => $cid,
                'enrollmentId' => $b['enrollmentId'],
                'averagePercent' => $avg !== null ? self::cleanNum($avg) : null,
                'letter' => $rung !== null ? $rung['letter'] : null,
                'gradeCount' => $b['count'],
            ];
            if ($rung !== null) {
                $totalGpaPoints += (float) $rung['gpaPoints'];
                $gpaCourseCount++;
            }
        }

        return [
            'userId' => $userId,
            'lines' => $lines,
            'gpa' => $gpaCourseCount > 0 ? self::cleanNum($totalGpaPoints / $gpaCourseCount) : null,
        ];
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

        if ($upper === 'POST' && $trimmed === '/grades') {
            return $this->create($body, $session);
        }
        if ($upper === 'GET' && $trimmed === '/grades') {
            return $this->list($query, $session);
        }
        if ($upper === 'GET' && preg_match('#^/enrollments/([^/]+)/grade-average$#', $trimmed, $m) === 1) {
            return $this->courseAverage(rawurldecode($m[1]), $query, $session);
        }
        if ($upper === 'GET' && preg_match('#^/users/([^/]+)/gpa$#', $trimmed, $m) === 1) {
            return $this->gpa(rawurldecode($m[1]), $session);
        }
        if ($upper === 'GET' && preg_match('#^/users/([^/]+)/transcript$#', $trimmed, $m) === 1) {
            return $this->transcript(rawurldecode($m[1]), $query, $session);
        }
        if (preg_match('#^/grades/([^/]+)$#', $trimmed, $m) === 1) {
            $id = rawurldecode($m[1]);

            return match ($upper) {
                'GET' => $this->read($id, $session),
                'PATCH' => $this->update($id, $body, $session),
                'DELETE' => $this->del($id, $session),
                default => ['status' => 405, 'body' => ['error' => 'Method not allowed']],
            };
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
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function create(array $body, ?array $session): array
    {
        if (self::sessionUserId($session) === null) {
            return $this->unauthorized();
        }
        if (! $this->isGradeAdmin($session)) {
            return $this->forbidden();
        }

        $enrollmentId = self::gradeIdentifier($body['enrollmentId'] ?? null);
        $assignmentId = self::gradeIdentifier($body['assignmentId'] ?? null);
        $studentId = self::gradeIdentifier($body['userId'] ?? null);
        $courseId = self::gradeIdentifier($body['courseId'] ?? null);

        if ($enrollmentId === '' || $assignmentId === '' || $studentId === '' || $courseId === '') {
            return $this->error(400, 'grade.error.foreignKeysRequired', 'enrollmentId, assignmentId, userId, and courseId are required');
        }
        $scorePoints = $body['scorePoints'] ?? null;
        $maxPoints = $body['maxPoints'] ?? null;
        if ((! is_int($scorePoints) && ! is_float($scorePoints)) || ! is_finite((float) $scorePoints) || (! is_int($maxPoints) && ! is_float($maxPoints)) || ! is_finite((float) $maxPoints)) {
            return $this->error(400, 'grade.error.scoreNumeric', 'scorePoints and maxPoints must be numbers');
        }
        if ($maxPoints <= 0) {
            return $this->error(400, 'grade.error.maxPointsPositive', 'maxPoints must be greater than zero');
        }
        if ($scorePoints < 0 || $scorePoints > $maxPoints) {
            return $this->error(400, 'grade.error.scoreOutOfRange', 'scorePoints must be between 0 and maxPoints');
        }

        $percent = self::toPercent((float) $scorePoints, (float) $maxPoints);
        $scale = isset($body['scale']) && is_array($body['scale']) && isset($body['scale']['rungs']) ? $body['scale'] : null;
        /** @var array{name:string,rungs:list<array{letter:string,minPercent:int|float,gpaPoints:int|float}>}|null $scale */
        $letter = $percent !== null && $scale !== null ? self::resolveLetter($percent, $scale) : null;
        $now = self::isoNow();

        return $this->withGradeWrite(function () use ($enrollmentId, $assignmentId, $studentId, $courseId, $scorePoints, $maxPoints, $letter, $body, $now): array {
            $enrollmentCond = ['field' => 'enrollmentId', 'operator' => '=', 'value' => $enrollmentId];
            $existing = $this->store()->findOne(self::TABLE, [$enrollmentCond]);
            if ($existing !== null && ((string) $existing['userId'] !== $studentId || (string) $existing['courseId'] !== $courseId)) {
                return $this->error(400, 'grade.error.invalidEnrollment', 'Enrollment is already associated with a different student or course');
            }
            $dup = $this->store()->findOne(self::TABLE, [
                $enrollmentCond,
                ['field' => 'assignmentId', 'operator' => '=', 'value' => $assignmentId],
            ]);
            if ($dup !== null) {
                return $this->error(409, 'grade.error.duplicate', 'This assignment already has a grade for the enrollment');
            }
            $res = $this->store()->create(self::TABLE, [
                'enrollmentId' => $enrollmentId,
                'assignmentId' => $assignmentId,
                'userId' => $studentId,
                'courseId' => $courseId,
                'scorePoints' => $scorePoints,
                'maxPoints' => $maxPoints,
                'letter' => $letter,
                'comment' => isset($body['comment']) && is_string($body['comment']) ? $body['comment'] : null,
                'postedAt' => $now,
                'createdAt' => $now,
                'updatedAt' => $now,
            ]);

            return ['status' => 201, 'body' => self::normalizeGrade($res['data'] ?? [])];
        });
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function list(array $query, ?array $session): array
    {
        $sessionUserId = self::sessionUserId($session);
        if ($sessionUserId === null) {
            return $this->unauthorized();
        }
        $p = isset($query['page']) && is_numeric($query['page']) ? (int) $query['page'] : 1;
        $page = max(1, $p ?: 1);
        $pp = isset($query['perPage']) && is_numeric($query['perPage']) ? (int) $query['perPage'] : 20;
        $perPage = min(100, max(1, $pp ?: 20));

        $isAdmin = $this->isGradeAdmin($session);
        $where = [];
        if (isset($query['enrollmentId']) && is_string($query['enrollmentId']) && $query['enrollmentId'] !== '') {
            $where[] = ['field' => 'enrollmentId', 'operator' => '=', 'value' => $query['enrollmentId']];
        }
        if ($isAdmin) {
            if (isset($query['userId']) && is_string($query['userId']) && $query['userId'] !== '') {
                $where[] = ['field' => 'userId', 'operator' => '=', 'value' => $query['userId']];
            }
        } else {
            $where[] = ['field' => 'userId', 'operator' => '=', 'value' => $sessionUserId];
        }
        if (isset($query['courseId']) && is_string($query['courseId']) && $query['courseId'] !== '') {
            $where[] = ['field' => 'courseId', 'operator' => '=', 'value' => $query['courseId']];
        }
        if (isset($query['assignmentId']) && is_string($query['assignmentId']) && $query['assignmentId'] !== '') {
            $where[] = ['field' => 'assignmentId', 'operator' => '=', 'value' => $query['assignmentId']];
        }

        $rows = $this->store()->findMany(self::TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'postedAt', 'direction' => 'desc']],
            'limit' => $perPage,
            'offset' => ($page - 1) * $perPage,
        ]);

        return ['status' => 200, 'body' => ['data' => array_map(self::normalizeGrade(...), $rows), 'page' => $page, 'perPage' => $perPage]];
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function read(string $id, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->unauthorized();
        }
        $grade = $this->store()->findById(self::TABLE, $id);
        if ($grade === null) {
            return $this->error(404, 'grade.error.notFound', 'Grade not found');
        }
        if ((string) $grade['userId'] !== $userId && ! $this->isGradeAdmin($session)) {
            return $this->forbidden();
        }

        return ['status' => 200, 'body' => self::normalizeGrade($grade)];
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function update(string $id, array $body, ?array $session): array
    {
        if (self::sessionUserId($session) === null) {
            return $this->unauthorized();
        }
        if (! $this->isGradeAdmin($session)) {
            return $this->forbidden();
        }

        return $this->withGradeWrite(function () use ($id, $body): array {
            $grade = $this->store()->findById(self::TABLE, $id);
            if ($grade === null) {
                return $this->error(404, 'grade.error.notFound', 'Grade not found');
            }
            $nextScore = array_key_exists('scorePoints', $body) && $body['scorePoints'] !== null ? $body['scorePoints'] : (float) $grade['scorePoints'];
            $nextMax = array_key_exists('maxPoints', $body) && $body['maxPoints'] !== null ? $body['maxPoints'] : (float) $grade['maxPoints'];
            if ((! is_int($nextScore) && ! is_float($nextScore)) || ! is_finite((float) $nextScore) || (! is_int($nextMax) && ! is_float($nextMax)) || ! is_finite((float) $nextMax)) {
                return $this->error(400, 'grade.error.scoreNumeric', 'scorePoints and maxPoints must be numbers');
            }
            if ($nextMax <= 0) {
                return $this->error(400, 'grade.error.maxPointsPositive', 'maxPoints must be greater than zero');
            }
            if ($nextScore < 0 || $nextScore > $nextMax) {
                return $this->error(400, 'grade.error.scoreOutOfRange', 'scorePoints must be between 0 and maxPoints');
            }

            $data = ['updatedAt' => self::isoNow()];
            if (array_key_exists('scorePoints', $body) && $body['scorePoints'] !== null) {
                $data['scorePoints'] = $nextScore;
            }
            if (array_key_exists('maxPoints', $body) && $body['maxPoints'] !== null) {
                $data['maxPoints'] = $nextMax;
            }
            if (array_key_exists('comment', $body)) {
                $data['comment'] = $body['comment'];
            }
            if (isset($body['scale']) && is_array($body['scale']) && isset($body['scale']['rungs'])) {
                /** @var array{name:string,rungs:list<array{letter:string,minPercent:int|float,gpaPoints:int|float}>} $scale */
                $scale = $body['scale'];
                $percent = self::toPercent((float) $nextScore, (float) $nextMax);
                $data['letter'] = $percent !== null ? self::resolveLetter($percent, $scale) : null;
            }
            $mutation = $this->store()->updateById(self::TABLE, $id, $data);

            return ['status' => 200, 'body' => self::normalizeGrade($mutation['data'] ?? array_merge($grade, $data))];
        });
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function del(string $id, ?array $session): array
    {
        if (self::sessionUserId($session) === null) {
            return $this->unauthorized();
        }
        if (! $this->isGradeAdmin($session)) {
            return $this->forbidden();
        }
        $res = $this->store()->deleteById(self::TABLE, $id);
        if ($res['affected'] === 0) {
            return $this->error(404, 'grade.error.notFound', 'Grade not found');
        }

        return ['status' => 204, 'body' => null];
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function courseAverage(string $enrollmentId, array $query, ?array $session): array
    {
        $sessionUserId = self::sessionUserId($session);
        if ($sessionUserId === null) {
            return $this->unauthorized();
        }
        $wantsRaw = ($query['scale'] ?? null) === 'raw';
        $avg = $this->getCourseAverage($enrollmentId, $wantsRaw ? null : self::defaultGradeScale());
        if ($avg === null) {
            return $this->error(404, 'grade.error.noGrades', 'No grades found');
        }
        if ((string) $avg['userId'] !== $sessionUserId && ! $this->isGradeAdmin($session)) {
            return $this->forbidden();
        }

        return ['status' => 200, 'body' => $avg];
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function gpa(string $userId, ?array $session): array
    {
        $sessionUserId = self::sessionUserId($session);
        if ($sessionUserId === null) {
            return $this->unauthorized();
        }
        if ($userId !== $sessionUserId && ! $this->isGradeAdmin($session)) {
            return $this->forbidden();
        }
        $result = $this->getGpa($userId, self::defaultGradeScale());
        if ($result === null) {
            return $this->error(404, 'grade.error.noGrades', 'No grades found');
        }

        return ['status' => 200, 'body' => $result];
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function transcript(string $userId, array $query, ?array $session): array
    {
        $sessionUserId = self::sessionUserId($session);
        if ($sessionUserId === null) {
            return $this->unauthorized();
        }
        if ($userId !== $sessionUserId && ! $this->isGradeAdmin($session)) {
            return $this->forbidden();
        }
        $wantsRaw = ($query['scale'] ?? null) === 'raw';
        $result = $this->getTranscript($userId, $wantsRaw ? null : self::defaultGradeScale());
        if ($result === null) {
            return $this->error(404, 'grade.error.noGrades', 'No grades found');
        }

        return ['status' => 200, 'body' => $result];
    }

    /**
     * @template T
     *
     * @param  callable():T  $work
     * @return T
     */
    private function withGradeWrite(callable $work): mixed
    {
        if (! $this->database->hasPool()) {
            return $work();
        }

        return $this->database->transaction(static fn (): mixed => $work());
    }

    /** @return array{status:int,body:array{error:string,errorKey:string}} */
    private function unauthorized(): array
    {
        return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
    }

    /** @return array{status:int,body:array{error:string,errorKey:string}} */
    private function forbidden(): array
    {
        return $this->error(403, 'grade.error.forbidden', 'Access denied');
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

    /** @param array<string,mixed>|null $session */
    private static function sessionUserId(?array $session): ?string
    {
        if ($session === null || ! isset($session['userId']) || ! is_string($session['userId']) || $session['userId'] === '') {
            return null;
        }

        return $session['userId'];
    }

    private static function gradeIdentifier(mixed $value): string
    {
        if (! is_string($value)) {
            return '';
        }
        $id = trim($value);
        if (preg_match('/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i', $id) === 1) {
            return strtolower($id);
        }

        return $id;
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeGrade(array $row): array
    {
        return [
            'id' => (string) ($row['id'] ?? ''),
            'enrollmentId' => (string) ($row['enrollmentId'] ?? ''),
            'assignmentId' => (string) ($row['assignmentId'] ?? ''),
            'userId' => (string) ($row['userId'] ?? ''),
            'courseId' => (string) ($row['courseId'] ?? ''),
            'scorePoints' => self::cleanNum((float) ($row['scorePoints'] ?? 0)),
            'maxPoints' => self::cleanNum((float) ($row['maxPoints'] ?? 0)),
            'letter' => isset($row['letter']) && $row['letter'] !== '' ? (string) $row['letter'] : null,
            'comment' => isset($row['comment']) ? (string) $row['comment'] : null,
            'postedAt' => (string) ($row['postedAt'] ?? ''),
            'createdAt' => (string) ($row['createdAt'] ?? ''),
            'updatedAt' => (string) ($row['updatedAt'] ?? ''),
        ];
    }

    private static function cleanNum(float $val): int|float
    {
        return floor($val) === $val ? (int) $val : $val;
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
