<?php

declare(strict_types=1);

namespace Molecule\Resources;

use DateTimeImmutable;
use DateTimeZone;
use Illuminate\Database\Connection;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\DataStore;
use PDO;
use Throwable;

/**
 * Course / module / module-item / enrollment CRUD service and ACL assertions (`@molecule/api-resource-course`).
 */
final readonly class CourseResource
{
    public const string COURSES_TABLE = 'courses';

    public const string COURSE_MODULES_TABLE = 'course_modules';

    public const string COURSE_MODULE_ITEMS_TABLE = 'course_module_items';

    public const string COURSE_ENROLLMENTS_TABLE = 'course_enrollments';

    private Database $database;

    public function __construct(Bonds $bonds)
    {
        $this->database = new Database($bonds);
    }

    public static function schemaSql(): string
    {
        return <<<'SQL'
CREATE TABLE IF NOT EXISTS "courses" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "org_id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT,
  "slug" TEXT,
  "status" TEXT NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'published', 'archived')),
  "created_by" TEXT NOT NULL,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "courses_org_slug_idx" ON "courses" ("org_id", "slug") WHERE "slug" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "courses_org_status_idx" ON "courses" ("org_id", "status");

CREATE TABLE IF NOT EXISTS "course_modules" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "course_id" TEXT NOT NULL REFERENCES "courses"("id") ON DELETE CASCADE,
  "title" TEXT NOT NULL,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "course_modules_course_idx" ON "course_modules" ("course_id", "sort_order");

CREATE TABLE IF NOT EXISTS "course_module_items" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "module_id" TEXT NOT NULL REFERENCES "course_modules"("id") ON DELETE CASCADE,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('video', 'reading', 'quiz', 'assignment')),
  "payload" TEXT NOT NULL DEFAULT '{}',
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "course_module_items_module_idx" ON "course_module_items" ("module_id", "sort_order");

CREATE TABLE IF NOT EXISTS "course_enrollments" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "user_id" TEXT NOT NULL,
  "course_id" TEXT NOT NULL REFERENCES "courses"("id") ON DELETE CASCADE,
  "role" TEXT NOT NULL DEFAULT 'student' CHECK ("role" IN ('student', 'instructor', 'ta', 'observer')),
  "status" TEXT NOT NULL DEFAULT 'active' CHECK ("status" IN ('active', 'invited', 'completed', 'dropped')),
  "enrolled_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "course_enrollments_user_course_idx" ON "course_enrollments" ("user_id", "course_id");
CREATE INDEX IF NOT EXISTS "course_enrollments_course_role_idx" ON "course_enrollments" ("course_id", "role", "status");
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
     * @param  array{org_id:string,title:string,created_by:string,description?:?string,slug?:?string,status?:string}  $input
     * @return array<string,mixed>
     */
    public function createCourse(array $input): array
    {
        $now = self::isoNow();
        $result = $this->store()->create(self::COURSES_TABLE, [
            'org_id' => $input['org_id'],
            'title' => $input['title'],
            'description' => $input['description'] ?? null,
            'slug' => $input['slug'] ?? null,
            'status' => $input['status'] ?? 'draft',
            'created_by' => $input['created_by'],
            'created_at' => $now,
            'updated_at' => $now,
        ]);

        return $result['data'] ?? [];
    }

    /** @return array<string,mixed>|null */
    public function getCourse(string $courseId): ?array
    {
        return $this->store()->findById(self::COURSES_TABLE, $courseId);
    }

    /** @return array<string,mixed> */
    public function requireCourse(string $courseId): array
    {
        $course = $this->getCourse($courseId);
        if ($course === null) {
            throw new CourseNotFoundError($courseId);
        }

        return $course;
    }

    /**
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>|null
     */
    public function updateCourse(string $courseId, array $patch): ?array
    {
        $result = $this->store()->updateById(self::COURSES_TABLE, $courseId, $patch);

        return $result['data'];
    }

    public function deleteCourse(string $courseId): bool
    {
        $result = $this->store()->deleteById(self::COURSES_TABLE, $courseId);

        return $result['affected'] > 0;
    }

    /**
     * @param  array{limit?:int,offset?:int,status?:string}  $options
     * @return array{data:list<array<string,mixed>>,total:int,limit:int,offset:int}
     */
    public function listCourses(string $orgId, array $options = []): array
    {
        $limit = $options['limit'] ?? 20;
        $offset = $options['offset'] ?? 0;
        $where = [['field' => 'org_id', 'operator' => '=', 'value' => $orgId]];
        if (isset($options['status']) && $options['status'] !== '') {
            $where[] = ['field' => 'status', 'operator' => '=', 'value' => $options['status']];
        }
        $store = $this->store();
        $data = $store->findMany(self::COURSES_TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'created_at', 'direction' => 'desc']],
            'limit' => $limit,
            'offset' => $offset,
        ]);
        $total = $store->count(self::COURSES_TABLE, $where);

        return ['data' => $data, 'total' => $total, 'limit' => $limit, 'offset' => $offset];
    }

    /**
     * @param  array{course_id:string,title:string,sort_order:int}  $input
     * @return array<string,mixed>
     */
    public function createModule(array $input): array
    {
        $now = self::isoNow();
        $result = $this->store()->create(self::COURSE_MODULES_TABLE, [
            'course_id' => $input['course_id'],
            'title' => $input['title'],
            'sort_order' => $input['sort_order'],
            'created_at' => $now,
            'updated_at' => $now,
        ]);

        return self::normalizeModule($result['data'] ?? []);
    }

    /** @return array<string,mixed>|null */
    public function getModule(string $moduleId): ?array
    {
        $row = $this->store()->findById(self::COURSE_MODULES_TABLE, $moduleId);

        return $row !== null ? self::normalizeModule($row) : null;
    }

    /**
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>|null
     */
    public function updateModule(string $moduleId, array $patch): ?array
    {
        $result = $this->store()->updateById(self::COURSE_MODULES_TABLE, $moduleId, $patch);

        return $result['data'] !== null ? self::normalizeModule($result['data']) : null;
    }

    public function deleteModule(string $moduleId): bool
    {
        $result = $this->store()->deleteById(self::COURSE_MODULES_TABLE, $moduleId);

        return $result['affected'] > 0;
    }

    /** @return list<array<string,mixed>> */
    public function listModules(string $courseId): array
    {
        $rows = $this->store()->findMany(self::COURSE_MODULES_TABLE, [
            'where' => [['field' => 'course_id', 'operator' => '=', 'value' => $courseId]],
            'orderBy' => [['field' => 'sort_order', 'direction' => 'asc']],
        ]);

        return array_map(self::normalizeModule(...), $rows);
    }

    /**
     * @param  array{module_id:string,kind:string,payload:mixed,sort_order:int}  $input
     * @return array<string,mixed>
     */
    public function createModuleItem(array $input): array
    {
        $now = self::isoNow();
        $result = $this->store()->create(self::COURSE_MODULE_ITEMS_TABLE, [
            'module_id' => $input['module_id'],
            'kind' => $input['kind'],
            'payload' => json_encode($input['payload'], JSON_THROW_ON_ERROR),
            'sort_order' => $input['sort_order'],
            'created_at' => $now,
            'updated_at' => $now,
        ]);

        return self::normalizeModuleItem($result['data'] ?? []);
    }

    /** @return array<string,mixed>|null */
    public function getModuleItem(string $itemId): ?array
    {
        $row = $this->store()->findById(self::COURSE_MODULE_ITEMS_TABLE, $itemId);

        return $row !== null ? self::normalizeModuleItem($row) : null;
    }

    /**
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>|null
     */
    public function updateModuleItem(string $itemId, array $patch): ?array
    {
        if (array_key_exists('payload', $patch)) {
            $patch['payload'] = json_encode($patch['payload'], JSON_THROW_ON_ERROR);
        }
        $result = $this->store()->updateById(self::COURSE_MODULE_ITEMS_TABLE, $itemId, $patch);

        return $result['data'] !== null ? self::normalizeModuleItem($result['data']) : null;
    }

    public function deleteModuleItem(string $itemId): bool
    {
        $result = $this->store()->deleteById(self::COURSE_MODULE_ITEMS_TABLE, $itemId);

        return $result['affected'] > 0;
    }

    /** @return list<array<string,mixed>> */
    public function listModuleItems(string $moduleId): array
    {
        $rows = $this->store()->findMany(self::COURSE_MODULE_ITEMS_TABLE, [
            'where' => [['field' => 'module_id', 'operator' => '=', 'value' => $moduleId]],
            'orderBy' => [['field' => 'sort_order', 'direction' => 'asc']],
        ]);

        return array_map(self::normalizeModuleItem(...), $rows);
    }

    /**
     * @param  array{user_id:string,course_id:string,role:string,status?:string}  $input
     * @return array<string,mixed>
     */
    public function createEnrollment(array $input): array
    {
        $existing = $this->getEnrollment($input['user_id'], $input['course_id']);
        if ($existing !== null) {
            return $existing;
        }
        $now = self::isoNow();
        try {
            $result = $this->store()->create(self::COURSE_ENROLLMENTS_TABLE, [
                'user_id' => $input['user_id'],
                'course_id' => $input['course_id'],
                'role' => $input['role'],
                'status' => $input['status'] ?? 'active',
                'enrolled_at' => $now,
                'updated_at' => $now,
            ]);

            return $result['data'] ?? [];
        } catch (Throwable $error) {
            $winner = $this->getEnrollment($input['user_id'], $input['course_id']);
            if ($winner !== null) {
                return $winner;
            }
            throw $error;
        }
    }

    /**
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>|null
     */
    public function updateEnrollment(string $enrollmentId, array $patch): ?array
    {
        $result = $this->store()->updateById(self::COURSE_ENROLLMENTS_TABLE, $enrollmentId, $patch);

        return $result['data'];
    }

    public function deleteEnrollment(string $enrollmentId): bool
    {
        $result = $this->store()->deleteById(self::COURSE_ENROLLMENTS_TABLE, $enrollmentId);

        return $result['affected'] > 0;
    }

    /** @return array<string,mixed>|null */
    public function getEnrollment(string $userId, string $courseId): ?array
    {
        return $this->store()->findOne(self::COURSE_ENROLLMENTS_TABLE, [
            ['field' => 'user_id', 'operator' => '=', 'value' => $userId],
            ['field' => 'course_id', 'operator' => '=', 'value' => $courseId],
        ]);
    }

    /**
     * @param  array{role?:string,status?:string}  $options
     * @return list<array<string,mixed>>
     */
    public function listEnrollments(string $courseId, array $options = []): array
    {
        $where = [['field' => 'course_id', 'operator' => '=', 'value' => $courseId]];
        if (isset($options['role']) && $options['role'] !== '') {
            $where[] = ['field' => 'role', 'operator' => '=', 'value' => $options['role']];
        }
        if (isset($options['status']) && $options['status'] !== '') {
            $where[] = ['field' => 'status', 'operator' => '=', 'value' => $options['status']];
        }

        return $this->store()->findMany(self::COURSE_ENROLLMENTS_TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'enrolled_at', 'direction' => 'asc']],
        ]);
    }

    public function isCourseStaff(string $userId, string $courseId): bool
    {
        $course = $this->getCourse($courseId);
        if ($course === null) {
            return false;
        }
        if ((string) $course['created_by'] === $userId) {
            return true;
        }
        $staff = $this->store()->findOne(self::COURSE_ENROLLMENTS_TABLE, [
            ['field' => 'course_id', 'operator' => '=', 'value' => $courseId],
            ['field' => 'user_id', 'operator' => '=', 'value' => $userId],
            ['field' => 'status', 'operator' => '=', 'value' => 'active'],
        ]);
        if ($staff === null) {
            return false;
        }

        return in_array((string) $staff['role'], ['instructor', 'ta'], true);
    }

    public function isEnrolled(string $userId, string $courseId): bool
    {
        $enrollment = $this->store()->findOne(self::COURSE_ENROLLMENTS_TABLE, [
            ['field' => 'course_id', 'operator' => '=', 'value' => $courseId],
            ['field' => 'user_id', 'operator' => '=', 'value' => $userId],
            ['field' => 'status', 'operator' => '=', 'value' => 'active'],
        ]);

        return $enrollment !== null;
    }

    public function assertCourseStaff(string $userId, string $courseId): void
    {
        $course = $this->getCourse($courseId);
        if ($course === null) {
            throw new CourseNotFoundError($courseId);
        }
        if ($this->isCourseStaff($userId, $courseId)) {
            return;
        }
        throw new NotCourseStaffError($userId, $courseId);
    }

    public function assertEnrolled(string $userId, string $courseId): void
    {
        $course = $this->getCourse($courseId);
        if ($course === null) {
            throw new CourseNotFoundError($courseId);
        }
        if ($this->isEnrolled($userId, $courseId)) {
            return;
        }
        throw new NotEnrolledError($userId, $courseId);
    }

    private function store(): DataStore
    {
        return $this->database->getStore();
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeModule(array $row): array
    {
        if (isset($row['sort_order'])) {
            $row['sort_order'] = (int) $row['sort_order'];
        }

        return $row;
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeModuleItem(array $row): array
    {
        if (isset($row['sort_order'])) {
            $row['sort_order'] = (int) $row['sort_order'];
        }
        if (isset($row['payload']) && is_string($row['payload'])) {
            try {
                $row['payload'] = json_decode($row['payload'], true, flags: JSON_THROW_ON_ERROR);
            } catch (Throwable) {
                // Keep raw value if not valid JSON.
            }
        }

        return $row;
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
