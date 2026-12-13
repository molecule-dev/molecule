<?php

declare(strict_types=1);

namespace Molecule\Utilities;

final class RoomCapacityExceededError extends RoomError
{
    public function __construct(
        public readonly string $roomId,
        public readonly int $capacity,
    ) {
        parent::__construct("Room {$roomId} is at capacity ({$capacity})");
    }
}
