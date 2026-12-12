<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;

final class SlackNotifications extends WebhookNotifications
{
    public function __construct(private readonly ?string $webhookUrl = null, int $timeoutMs = 10000, ClientInterface $client = new Client)
    {
        parent::__construct(timeoutMs: $timeoutMs, client: $client);
    }

    protected function channel(): string
    {
        return 'slack';
    }

    protected function endpoint(): string
    {
        return $this->webhookUrl ?? (getenv('NOTIFICATIONS_SLACK_WEBHOOK_URL') ?: '');
    }

    protected function payload(array $notification): array
    {
        return ['text' => '*'.$notification['subject']."*\n".$notification['body']];
    }
}
