<?php

declare(strict_types=1);

namespace Molecule\Resources;

use RuntimeException;

/**
 * Thrown when a user is not course staff (`@molecule/api-resource-course`).
 */
final class NotCourseStaffError extends RuntimeException
{
    public readonly string $errorKey;

    public function __construct(public readonly string $userId, public readonly string $courseId)
    {
        $this->errorKey = 'resourceCourse.error.notCourseStaff';
        parent::__construct("User {$userId} is not staff for course {$courseId}");
    }
}
