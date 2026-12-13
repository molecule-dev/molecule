<?php

declare(strict_types=1);

namespace Molecule\Resources;

use RuntimeException;

/**
 * Thrown when a referenced course does not exist (`@molecule/api-resource-course`).
 */
final class CourseNotFoundError extends RuntimeException
{
    public readonly string $errorKey;

    public function __construct(public readonly string $courseId)
    {
        $this->errorKey = 'resourceCourse.error.courseNotFound';
        parent::__construct("Course not found: {$courseId}");
    }
}
