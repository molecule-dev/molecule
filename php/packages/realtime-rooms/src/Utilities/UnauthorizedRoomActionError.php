<?php

declare(strict_types=1);

namespace Molecule\Utilities;

final class UnauthorizedRoomActionError extends RoomError
{
    public function __construct(
        public readonly string $roomId,
        public readonly string $userId,
        public readonly ?string $requiredRole = null,
    ) {
        parent::__construct(
            $requiredRole !== null && $requiredRole !== ''
                ? "User {$userId} is not authorised as {$requiredRole} on room {$roomId}"
                : "User {$userId} is not a member of room {$roomId}",
        );
    }
}
