<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Contracts\LogWriter;
use Ramsey\Uuid\Uuid;

final class ConsoleTracker
{
    /** @var array<string,mixed>|null */
    private ?array $user = null;

    public function __construct(private readonly LogWriter $logger) {}

    /** @param array<string,mixed>|null $user */
    public function setUser(?array $user): void
    {
        $this->user = $user;
    }

    /** @param array<string,mixed> $context
     * @return array<string,mixed> */
    private function fields(array $context): array
    {
        $context['user'] ??= $this->user;
        $result = [];
        foreach (['tags', 'user', 'extra', 'request'] as $key) {
            if (isset($context[$key])) {
                $result[$key] = $context[$key];
            }
        }

        return $result;
    }

    /** @param array<string,mixed> $context */
    public function captureException(mixed $error, array $context = []): string
    {
        $eventId = Uuid::uuid4()->toString();
        $this->logger->error('error-tracking: exception captured', compact('eventId', 'error') + $this->fields($context));

        return $eventId;
    }

    /** @param array<string,mixed> $context */
    public function captureMessage(string $message, string $level = 'info', array $context = []): string
    {
        $eventId = Uuid::uuid4()->toString();
        $method = match ($level) {
            'error', 'fatal' => 'error',
            'warning' => 'warn',
            'debug' => 'debug',
            'info' => 'info',
            default => throw new \InvalidArgumentException('Unknown tracking level'),
        };
        $this->logger->$method('error-tracking: message captured', compact('eventId', 'message', 'level') + $this->fields($context));

        return $eventId;
    }

    public function flush(?int $timeoutMs = null): bool
    {
        return true;
    }
}
