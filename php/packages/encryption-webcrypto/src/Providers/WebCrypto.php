<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\Gcm;
use SensitiveParameter;

final class WebCrypto extends Gcm
{
    /** @param list<array{key:string,version:int}> $priorKeys */
    public function __construct(#[SensitiveParameter] string $key, int $keyVersion = 1, #[SensitiveParameter] array $priorKeys = [], string $algorithm = 'aes-256-gcm')
    {
        if ($algorithm !== 'aes-256-gcm') {
            throw new \InvalidArgumentException('The Web Crypto encryption bond supports AES-256-GCM.');
        }
        $this->initialize($key, $keyVersion, $priorKeys);
    }

    protected function web(): bool
    {
        return true;
    }
}
