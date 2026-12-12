<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Compliance extends Service
{
    protected function category(): string
    {
        return 'compliance';
    }

    protected function missing(): string
    {
        return 'Compliance provider not configured. Call setProvider() first.';
    }

    public function exportUserData(mixed $userId, mixed $format = null): mixed
    {
        return $this->forward('exportUserData', $userId, $format);
    }

    public function deleteUserData(mixed $userId, mixed $options = null): mixed
    {
        return $this->forward('deleteUserData', $userId, $options);
    }

    public function getConsent(mixed $userId): mixed
    {
        return $this->forward('getConsent', $userId);
    }

    public function setConsent(mixed $userId, mixed $consent): mixed
    {
        return $this->forward('setConsent', $userId, $consent);
    }

    public function getDataProcessingLog(mixed $userId): mixed
    {
        return $this->forward('getDataProcessingLog', $userId);
    }
}
