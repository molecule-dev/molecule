<?php

declare(strict_types=1);

namespace Molecule\Contracts;

interface EmailTransport
{
    /**
     * @param  array<string,mixed>  $message
     * @return array<string,mixed>
     */
    public function sendMail(array $message): array;
}
