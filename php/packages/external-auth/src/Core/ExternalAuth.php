<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class ExternalAuth extends Service
{
    protected function category(): string
    {
        return 'external-auth';
    }

    protected function missing(): string
    {
        return "No 'external-auth' provider bonded. Bond one first using bond('external-auth', provider).";
    }

    public function verifyUserToken(mixed $token): mixed
    {
        return $this->forward('verifyUserToken', $token);
    }
}
