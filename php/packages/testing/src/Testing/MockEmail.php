<?php

declare(strict_types=1);

namespace Molecule\Testing;

use Molecule\Contracts\EmailTransport;
use Ramsey\Uuid\Uuid;
use Throwable;

/**
 * In-memory mock email transport matching `@molecule/api-testing`'s `createMockEmail`.
 */
final class MockEmail implements EmailTransport
{
    /** @var list<array<string,mixed>> */
    public array $sentMessages = [];

    private ?Throwable $nextError = null;

    public function reset(): void
    {
        $this->sentMessages = [];
        $this->nextError = null;
    }

    public function failNext(Throwable $error): void
    {
        $this->nextError = $error;
    }

    /**
     * @param  array<string,mixed>  $message
     * @return array{accepted:list<string>,rejected:list<string>,messageId:string,response:string}
     */
    public function sendMail(array $message): array
    {
        if ($this->nextError !== null) {
            $err = $this->nextError;
            $this->nextError = null;
            throw $err;
        }

        $this->sentMessages[] = $message;

        $to = $message['to'] ?? [];
        $toList = is_array($to) && array_is_list($to) ? $to : [$to];
        $accepted = [];
        foreach ($toList as $addr) {
            if (is_string($addr)) {
                $accepted[] = $addr;
            } elseif (is_array($addr) && is_string($addr['address'] ?? null)) {
                $accepted[] = $addr['address'];
            }
        }

        return [
            'accepted' => $accepted,
            'rejected' => [],
            'messageId' => 'mock-'.Uuid::uuid4()->toString(),
            'response' => 'OK',
        ];
    }
}
