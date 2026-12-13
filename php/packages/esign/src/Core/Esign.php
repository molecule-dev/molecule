<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Esign extends Service
{
    protected function category(): string
    {
        return 'esign';
    }

    protected function missing(): string
    {
        return "E-signature provider not configured. Bond one first using bond('esign', provider).";
    }

    public function createSignatureRequest(mixed $input): mixed
    {
        return $this->forward('createSignatureRequest', $input);
    }

    public function getSignatureRequest(mixed $id): mixed
    {
        return $this->forward('getSignatureRequest', $id);
    }

    public function cancelSignatureRequest(mixed $id): mixed
    {
        return $this->forward('cancelSignatureRequest', $id);
    }

    public function getSignedDocument(mixed $id): mixed
    {
        return $this->forward('getSignedDocument', $id);
    }

    public function processWebhook(mixed $headers, mixed $body): mixed
    {
        return $this->forward('processWebhook', $headers, $body);
    }
}
