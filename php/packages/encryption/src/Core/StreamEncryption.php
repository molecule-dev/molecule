<?php

declare(strict_types=1);

namespace Molecule\Core;

interface StreamEncryption
{
    /** @param resource $input
     * @return \Generator<int,string> */
    public function encryptStream($input, string $context = '', ?int $chunkBytes = null): \Generator;

    /** @param resource $input
     * @return \Generator<int,string> */
    public function decryptStream($input, string $context = ''): \Generator;
}
