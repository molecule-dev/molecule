<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\Capture;
use Throwable;

final readonly class SmsCapture extends Capture
{
    /** @param array<string,mixed>|null $options
     * @return array<string,mixed> */
    public function send(string $to, string $message, ?array $options = null): array
    {
        $payload = compact('to', 'message');
        if ($options !== null) {
            $payload['options'] = $options;
        }

        return $this->sendEvent('sms', $to, $message, $payload, 'send', [$to, $message, $options], static fn ($id) => ['id' => $id, 'status' => 'sent', 'to' => $to]);
    }

    /** @param list<array{to:string,message:string,options?:array<string,mixed>}> $messages
     * @return array<string,mixed> */
    public function sendBulk(array $messages): array
    {
        $results = [];
        $failed = 0;
        foreach ($messages as $m) {
            try {
                $result = $this->send($m['to'], $m['message'], $m['options'] ?? null);
            } catch (Throwable) {
                $result = ['id' => '', 'status' => 'failed', 'to' => $m['to']];
            }
            if ($result['status'] === 'failed') {
                $failed++;
            }
            $results[] = $result;
        }

        return ['results' => $results, 'total' => count($messages), 'successful' => count($messages) - $failed, 'failed' => $failed];
    }

    /** @return array<string,mixed> */
    public function getStatus(string $messageId): array
    {
        return $this->real ? $this->delegate('getStatus', $messageId) : ['id' => $messageId, 'status' => 'sent'];
    }
}
