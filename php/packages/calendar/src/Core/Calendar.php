<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Calendar extends Service
{
    protected function category(): string
    {
        return 'calendar';
    }

    protected function missing(): string
    {
        return 'Calendar provider not configured. Call setProvider() first.';
    }

    protected function required(): bool
    {
        return false;
    }

    public function getOptionalProvider(): ?object
    {
        return $this->hasProvider() ? $this->getProvider() : null;
    }

    public function listCalendars(mixed $credentials): mixed
    {
        return $this->forward('listCalendars', $credentials);
    }

    public function listEvents(mixed $credentials, mixed $calendarId, mixed $options): mixed
    {
        return $this->forward('listEvents', $credentials, $calendarId, $options);
    }

    public function createEvent(mixed $credentials, mixed $calendarId, mixed $event): mixed
    {
        return $this->forward('createEvent', $credentials, $calendarId, $event);
    }

    public function updateEvent(mixed $credentials, mixed $calendarId, mixed $eventId, mixed $updates): mixed
    {
        return $this->forward('updateEvent', $credentials, $calendarId, $eventId, $updates);
    }

    public function deleteEvent(mixed $credentials, mixed $calendarId, mixed $eventId): mixed
    {
        return $this->forward('deleteEvent', $credentials, $calendarId, $eventId);
    }

    public function findFreeSlots(mixed $credentials, mixed $calendarIds, mixed $options): mixed
    {
        return $this->forward('findFreeSlots', $credentials, $calendarIds, $options);
    }
}
