<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Kyc extends Service
{
    protected function category(): string
    {
        return 'kyc';
    }

    protected function missing(): string
    {
        return "KYC provider not configured. Bond one first using bond('kyc', provider).";
    }

    protected function required(): bool
    {
        return false;
    }

    public function getOptionalProvider(): ?object
    {
        return $this->hasProvider() ? $this->getProvider() : null;
    }

    public function createVerificationSession(mixed $options): mixed
    {
        return $this->forward('createVerificationSession', $options);
    }

    public function getVerificationStatus(mixed $sessionId): mixed
    {
        return $this->forward('getVerificationStatus', $sessionId);
    }

    public function cancelVerificationSession(mixed $sessionId): mixed
    {
        return $this->forward('cancelVerificationSession', $sessionId);
    }

    public function processWebhook(mixed $headers, mixed $body): mixed
    {
        return $this->forward('processWebhook', $headers, $body);
    }
}
