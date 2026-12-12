<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class TwoFactor extends Service
{
    protected function category(): string
    {
        return 'two-factor';
    }

    protected function missing(): string
    {
        return "No 'two-factor' provider bonded. Bond one first using bond('two-factor', provider).";
    }

    public function generateSecret(): mixed
    {
        return $this->forward('generateSecret');
    }

    public function getUrls(mixed $params): mixed
    {
        return $this->forward('getUrls', $params);
    }

    public function verify(mixed $params): mixed
    {
        return $this->forward('verify', $params);
    }
}
