<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class VideoRooms extends Service
{
    protected function category(): string
    {
        return 'video-rooms';
    }

    protected function missing(): string
    {
        return "Video rooms provider not configured. Bond one first using bond('video-rooms', provider).";
    }

    public function createRoom(mixed $options = []): mixed
    {
        return $this->forward('createRoom', $options);
    }

    public function deleteRoom(mixed $name): mixed
    {
        return $this->forward('deleteRoom', $name);
    }

    public function getRoom(mixed $name): mixed
    {
        return $this->forward('getRoom', $name);
    }

    public function createMeetingToken(mixed $roomName, mixed $options = null): mixed
    {
        return $this->forward('createMeetingToken', $roomName, $options);
    }

    public function listRecordings(mixed $roomName): mixed
    {
        return $this->forward('listRecordings', $roomName);
    }
}
