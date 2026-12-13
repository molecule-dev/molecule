<?php

declare(strict_types=1);

namespace Molecule\Utilities;

final class RoomNotFoundError extends RoomError
{
    public function __construct(public readonly string $roomId)
    {
        parent::__construct("Room not found: {$roomId}");
    }
}
