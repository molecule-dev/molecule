<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeZone;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Throwable;

class WebhookNotifications
{
    public readonly string $name;

    public function __construct(private readonly ?string $url = null, private readonly ?string $secret = null, private readonly int $timeoutMs = 10000, private readonly ClientInterface $client = new Client, private readonly ?\Closure $clock = null)
    {
        $this->name = $this->channel();
    }

    protected function channel(): string
    {
        return 'webhook';
    }

    protected function endpoint(): string
    {
        return $this->url ?? (getenv('NOTIFICATIONS_WEBHOOK_URL') ?: '');
    }

    /** @param array<string,mixed> $notification
     * @return array<string,mixed> */
    protected function payload(array $notification): array
    {
        $time = $this->clock ? ($this->clock)() : new DateTimeImmutable;
        $body = ['subject' => $notification['subject'], 'body' => $notification['body'], 'timestamp' => $time->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z')];
        if (array_key_exists('metadata', $notification)) {
            $body['metadata'] = $notification['metadata'];
        }

        return $body;
    }

    /** @param array<string,mixed> $notification
     * @return array{success:bool,error?:string} */
    public function send(array $notification): array
    {
        $url = $this->endpoint();
        $slack = $this->name === 'slack';
        if (! $url) {
            return ['success' => false, 'error' => $slack ? 'Slack webhook URL not configured.' : 'Webhook URL not configured.'];
        }
        $body = json_encode($this->payload($notification), JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_LINE_TERMINATORS);
        $headers = ['Content-Type' => 'application/json'];
        $secret = $this->secret ?? getenv('NOTIFICATIONS_WEBHOOK_SECRET');
        if (! $slack && $secret !== false && $secret !== '') {
            $headers['X-Signature-256'] = 'sha256='.hash_hmac('sha256', $body, $secret);
        }
        try {
            $status = $this->client->request('POST', $url, ['headers' => $headers, 'body' => $body, 'timeout' => $this->timeoutMs / 1000, 'http_errors' => false])->getStatusCode();
            if ($status < 200 || $status >= 300) {
                return ['success' => false, 'error' => ($slack ? 'Slack' : 'Webhook')." returned HTTP $status"];
            }

            return ['success' => true];
        } catch (Throwable $error) {
            return ['success' => false, 'error' => str_replace($url, '[REDACTED]', $error->getMessage())];
        }
    }
}
