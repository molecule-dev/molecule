<?php

declare(strict_types=1);

namespace Molecule\Resources;

use RuntimeException;

/**
 * Thrown when a user is not actively enrolled in a course (`@molecule/api-resource-course`).
 */
final class NotEnrolledError extends RuntimeException
{
    public readonly string $errorKey;

    public function __construct(public readonly string $userId, public readonly string $courseId)
    {
        $this->errorKey = 'resourceCourse.error.notEnrolled';
        parent::__construct("User {$userId} is not enrolled in course {$courseId}");
    }
}
