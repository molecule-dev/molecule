<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\SmsGateway;
use RuntimeException;

final readonly class Vonage extends SmsGateway
{
    public function send(string $to, string $message, ?array $options = null): array
    {
        $id = $this->option('apiKey', 'VONAGE_API_KEY');
        $key = $this->option('apiSecret', 'VONAGE_API_SECRET');
        if ($id === '') {
            throw new RuntimeException('Vonage apiKey is required. Set config.apiKey or VONAGE_API_KEY.');
        }
        if ($key === '') {
            throw new RuntimeException('Vonage apiSecret is required. Set config.apiSecret or VONAGE_API_SECRET.');
        }
        $from = $options['from'] ?? $this->option('defaultFrom', 'VONAGE_FROM_NUMBER');
        if (! $from) {
            throw new RuntimeException('SMS sender number is required. Set config.defaultFrom, VONAGE_FROM_NUMBER, or options.from.');
        }
        if (! empty($options['scheduledAt'])) {
            throw new RuntimeException('Vonage SMS API does not support scheduled sending. Use a job scheduler to delay dispatch.');
        }
        $params = compact('to', 'from') + ['text' => $message];
        if (! empty($options['callbackUrl'])) {
            $params += ['callback' => $options['callbackUrl'], 'status-report-req' => true];
        }
        $data = $this->request('https://rest.nexmo.com/sms/json', $id, $key, ['json' => $params]);
        $row = $data['messages'][0] ?? throw new RuntimeException('Invalid SMS response.');
        $error = $row['error-text'] ?? $row['errorText'] ?? null;
        if ($row['status'] !== '0' && $error) {
            throw new RuntimeException("Vonage rejected the SMS to $to: $error");
        }

        return ['id' => $row['messageId'] ?? $row['message-id'] ?? '', 'status' => $row['status'] === '0' ? 'queued' : 'failed', 'to' => $row['to'] ?? $to];
    }

    public function getStatus(string $messageId): never
    {
        throw new RuntimeException('Vonage SMS API does not support message status polling. Use the callbackUrl option to receive delivery receipts via webhook.');
    }
}
