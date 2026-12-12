<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use DateTimeImmutable;

final readonly class ReceivedMessage
{
    /** @param array<string,mixed>|null $attributes
     * @param  Closure(bool,bool=): void  $settle
     */
    public function __construct(
        public string $id,
        public mixed $body,
        public string $receiptHandle,
        public ?array $attributes,
        public int $receiveCount,
        public ?DateTimeImmutable $sentTimestamp,
        private Closure $settle,
    ) {}

    public function ack(): void
    {
        ($this->settle)(true);
    }

    public function nack(bool $requeue = true): void
    {
        ($this->settle)(false, $requeue);
    }
}
