<?php

declare(strict_types=1);

namespace Molecule\Core;

final class HttpError extends \RuntimeException
{
    /** @param array<string,mixed> $request
     * @param array<string,mixed>|null $response */
    public function __construct(string $message, public readonly array $request, public readonly ?array $response = null, public readonly ?string $errorCode = null, public readonly bool $isTimeout = false, public readonly bool $isAborted = false)
    {
        parent::__construct($message);
    }

    public function withMessage(string $message): self
    {
        return new self($message, $this->request, $this->response, $this->errorCode, $this->isTimeout, $this->isAborted);
    }
}
