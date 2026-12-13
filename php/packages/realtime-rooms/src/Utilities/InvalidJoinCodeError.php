<?php

declare(strict_types=1);

namespace Molecule\Utilities;

final class InvalidJoinCodeError extends RoomError
{
    public function __construct(public readonly string $roomId)
    {
        parent::__construct("Invalid join code for room {$roomId}");
    }
}
