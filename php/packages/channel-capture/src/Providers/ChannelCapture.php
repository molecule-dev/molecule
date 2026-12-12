<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Bonds;
use Molecule\Core\Capture;

final readonly class ChannelCapture extends Capture
{
    public string $name;

    public function __construct(Bonds $registry, ?object $real = null)
    {
        parent::__construct($registry, $real);
        $this->name = $real && property_exists($real, 'name') ? $real->name : 'capture';
    }

    /** @param array<string,mixed> $message
     * @return array<string,mixed> */
    public function sendMessage(mixed $to, array $message): array
    {
        return $this->sendEvent('channel', $to, $message['text'] ?? null, compact('to', 'message'), 'sendMessage', [$to, $message], static fn ($id) => ['messageId' => $id, 'deliveredAt' => self::time()]);
    }

    /** @param array<string,string> $headers */
    public function verifyWebhookSignature(array $headers, string $body): bool
    {
        return $this->real && $this->delegate('verifyWebhookSignature', $headers, $body);
    }

    /** @return array<string,mixed> */
    public function parseInbound(mixed $payload): array
    {
        return $this->real ? $this->delegate('parseInbound', $payload) : ['from' => '', 'channel' => $this->name, 'payload' => $payload, 'receivedAt' => self::time()];
    }

    /** @return array<string,bool> */
    public function listSupportedFeatures(): array
    {
        return $this->real ? $this->delegate('listSupportedFeatures') : ['text' => true, 'buttons' => true, 'attachments' => true, 'threads' => true, 'signedWebhooks' => false];
    }
}
