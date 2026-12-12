<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class VideoMeetings extends Service
{
    protected function category(): string
    {
        return 'video-meetings';
    }

    protected function missing(): string
    {
        return "Video meetings provider not configured. Bond one first using bond('video-meetings', provider).";
    }

    public function createMeeting(mixed $options, mixed $userId = null): mixed
    {
        return $this->forward('createMeeting', $options, $userId);
    }

    public function getMeeting(mixed $meetingId): mixed
    {
        return $this->forward('getMeeting', $meetingId);
    }

    public function updateMeeting(mixed $meetingId, mixed $patch): mixed
    {
        return $this->forward('updateMeeting', $meetingId, $patch);
    }

    public function deleteMeeting(mixed $meetingId): mixed
    {
        return $this->forward('deleteMeeting', $meetingId);
    }

    public function listMeetings(mixed $userId, mixed $options = null): mixed
    {
        return $this->forward('listMeetings', $userId, $options);
    }
}
