<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\CurlHandler;
use GuzzleHttp\HandlerStack;
use Minishlink\WebPush\Subscription;
use Minishlink\WebPush\VAPID;
use Minishlink\WebPush\WebPush;
use Psr\Http\Client\ClientInterface;
use RuntimeException;
use Throwable;

final class WebPushProvider
{
    /** @var array<string,string>|null */
    private ?array $keys = null;

    /** @param array<string,string> $defaults */
    public function __construct(private readonly ?ClientInterface $client = null, #[\SensitiveParameter] private readonly array $defaults = []) {}

    /** @param array<string,string>|null $config */
    public function configure(#[\SensitiveParameter] ?array $config = null): void
    {
        $config = ($config ?? []) + $this->defaults;
        $email = $config['email'] ?? getenv('VAPID_EMAIL');
        $publicKey = $config['publicKey'] ?? getenv('VAPID_PUBLIC_KEY');
        $privateKey = $config['privateKey'] ?? getenv('VAPID_PRIVATE_KEY');
        if (! $email || ! $publicKey || ! $privateKey) {
            return;
        }
        $subject = str_starts_with($email, 'mailto:') || str_starts_with($email, 'https:') ? $email : 'mailto:'.$email;
        $keys = compact('publicKey', 'privateKey', 'subject');
        VAPID::validate($keys);
        $this->keys = $keys;
    }

    public function getPublicKey(): ?string
    {
        return $this->keys['publicKey'] ?? $this->defaults['publicKey'] ?? (getenv('VAPID_PUBLIC_KEY') ?: null);
    }

    /** @return array<string,string> */
    public function generateVapidKeys(): array
    {
        return VAPID::createVapidKeys();
    }

    private function transport(string $url): ClientInterface
    {
        $parts = parse_url($url);
        $host = $parts['host'] ?? '';
        if (($parts['scheme'] ?? '') !== 'https' || isset($parts['user']) || ! preg_match('/^[a-z0-9.-]+$/iD', $host) || ! filter_var($url, FILTER_VALIDATE_URL)) {
            throw new RuntimeException('Invalid Web Push endpoint.');
        }
        if ($this->client) {
            return $this->client;
        }
        // Resolve the subscription host once and pin the selected public address for this request.
        $address = gethostbyname($host);
        if (! filter_var($address, FILTER_VALIDATE_IP, FILTER_FLAG_GLOBAL_RANGE)) {
            throw new RuntimeException('Web Push requires a public address.');
        }
        $port = $parts['port'] ?? 443;

        return new Client(['timeout' => 30, 'handler' => HandlerStack::create(new CurlHandler), 'allow_redirects' => false, 'proxy' => '', 'curl' => [CURLOPT_RESOLVE => ["$host:$port:$address"], CURLOPT_PROXY => '']]);
    }

    /** @param array<string,mixed> $subscription
     * @param array<string,mixed> $payload
     * @param array<string,mixed>|null $options
     * @return array<string,mixed> */
    public function send(array $subscription, array $payload, ?array $options = null): array
    {
        if (! $this->keys) {
            $this->configure();
        }
        if (! $this->keys) {
            throw new RuntimeException('Push notifications not configured. Set VAPID_EMAIL, VAPID_PUBLIC_KEY, and VAPID_PRIVATE_KEY.');
        }
        $ttl = $options['ttl'] ?? 2419200;
        if (! is_numeric($ttl) || $ttl < 0) {
            throw new RuntimeException('TTL should be a number and should be at least 0');
        }
        $urgency = $options['urgency'] ?? 'normal';
        if (! in_array($urgency, ['very-low', 'low', 'normal', 'high'], true)) {
            throw new RuntimeException('Unsupported urgency specified.');
        }
        $params = ['TTL' => $ttl, 'urgency' => $urgency];
        if (isset($options['topic']) && $options['topic'] !== '') {
            $topic = $options['topic'];
            if (! preg_match('/^[A-Za-z0-9_-]+$/D', $topic)) {
                throw new RuntimeException('Unsupported characters set use the URL or filename-safe Base64 characters set');
            }
            if (strlen($topic) > 32) {
                throw new RuntimeException('use maximum of 32 characters from the URL or filename-safe Base64 characters set');
            }
            $params['topic'] = $topic;
        }
        if (empty($subscription['keys']['auth']) || empty($subscription['keys']['p256dh'])) {
            throw new RuntimeException('Missing Web Push subscription keys.');
        }
        $subscription['contentEncoding'] = 'aes128gcm';
        $driver = new WebPush(['VAPID' => $this->keys], [], $this->transport($subscription['endpoint']));
        $driver->setAutomaticPadding(false);
        $report = $driver->sendOneNotification(Subscription::create($subscription), json_encode($payload, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), $params);
        $response = $report->getResponse() ?? throw new RuntimeException('Web Push delivery failed.');
        $statusCode = $response->getStatusCode();
        $headers = [];
        foreach ($response->getHeaders() as $key => $values) {
            $headers[strtolower($key)] = implode(', ', $values);
        }
        $body = (string) $response->getBody();
        if (! $report->isSuccess()) {
            throw new PushServiceError($statusCode, $headers, $body);
        }

        return compact('statusCode', 'headers', 'body');
    }

    /** @param list<array<string,mixed>> $subscriptions
     * @param array<string,mixed> $payload
     * @param array<string,mixed>|null $options
     * @return list<array<string,mixed>> */
    public function sendMany(array $subscriptions, array $payload, ?array $options = null): array
    {
        $rows = [];
        foreach ($subscriptions as $subscription) {
            try {
                $result = $this->send($subscription, $payload, $options);
                $rows[] = compact('subscription', 'result');
            } catch (Throwable $error) {
                $rows[] = compact('subscription', 'error');
            }
        }

        return $rows;
    }
}
