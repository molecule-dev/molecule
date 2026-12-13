<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Handler\CurlMultiHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Promise\Create;
use GuzzleHttp\Promise\EachPromise;
use GuzzleHttp\Promise\PromiseInterface;
use Psr\Http\Message\ResponseInterface;
use Ramsey\Uuid\Uuid;
use RuntimeException;
use Throwable;

class HttpWebhook
{
    /** @var array<string,array<string,mixed>> */
    protected array $registrations = [];

    /** @var array<string,array<string,mixed>> */
    private array $deliveries = [];

    private readonly ClientInterface $client;

    /** @param array<string,mixed> $config */
    public function __construct(protected readonly array $config = [], ?ClientInterface $client = null)
    {
        $this->client = $client ?? new Client(['handler' => HandlerStack::create(new CurlMultiHandler)]);
    }

    protected function queued(): bool
    {
        return false;
    }

    /** @param list<string> $events
     * @param array<string,mixed>|null $options
     * @return array<string,mixed> */
    public function register(string $url, array $events, ?array $options = null): array
    {
        $id = Uuid::uuid4()->toString();
        $registration = compact('id', 'url', 'events') + ['secret' => $options['secret'] ?? Uuid::uuid4()->toString(), 'active' => true, 'createdAt' => self::now()];
        $this->registrations[$id] = $registration + ['headers' => $options['headers'] ?? [], 'retryCount' => $options['retryCount'] ?? ($this->queued() ? ($this->config['maxRetries'] ?? 5) : ($this->config['retryCount'] ?? 3))];

        return $registration;
    }

    private static function now(): string
    {
        return (new \DateTimeImmutable('now', new \DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }

    public function unregister(string $webhookId): void
    {
        if (! isset($this->registrations[$webhookId])) {
            throw new RuntimeException('Webhook "'.$webhookId.'" does not exist.');
        }
        unset($this->registrations[$webhookId]);
    }

    /** @return list<array<string,mixed>> */
    public function list(): array
    {
        $rows = array_values($this->registrations);
        foreach ($rows as &$row) {
            unset($row['headers'],$row['retryCount']);
        }

        return $rows;
    }

    /** @param array<string,int>|null $options
     * @return list<array<string,mixed>> */
    public function getDeliveryLog(string $webhookId, ?array $options = null): array
    {
        $rows = array_filter($this->deliveries, fn ($d) => $d['webhookId'] === $webhookId);
        usort($rows, fn ($a, $b) => strcmp($b['createdAt'], $a['createdAt']));

        return array_slice($rows, $options['offset'] ?? 0, $options['limit'] ?? 50);
    }

    /** @return list<array<string,mixed>> */
    public function dispatch(string $event, mixed $payload): array
    {
        $jobs = [];
        foreach ($this->registrations as $id => $row) {
            if (in_array($event, $row['events'], true)) {
                $jobs[] = $this->job($id, $event, $payload);
            }
        }

        return $this->submit($jobs);
    }

    /** @return array<string,mixed> */
    private function job(string $webhookId, string $event, mixed $payload): array
    {
        return compact('webhookId', 'event', 'payload') + ['id' => Uuid::uuid4()->toString(), 'createdAt' => self::now()];
    }

    /** @return array<string,mixed> */
    public function retry(string $deliveryId): array
    {
        $original = $this->deliveries[$deliveryId] ?? throw new RuntimeException('Delivery "'.$deliveryId.'" does not exist.');
        $id = $original['webhookId'];
        if (! isset($this->registrations[$id])) {
            throw new RuntimeException('Webhook "'.$id.'" no longer exists.');
        }
        $job = $this->job($id, $original['event'], $original['payload']);
        if (! $this->queued()) {
            $job['deliveryKey'] = $original['deliveryKey'];
        }

        return $this->submit([$job])[0];
    }

    /** @param list<array<string,mixed>> $jobs
     * @return list<array<string,mixed>> */
    protected function submit(array $jobs): array
    {
        return $this->runJobs($jobs, max(1, count($jobs)));
    }

    /** @param list<array<string,mixed>> $jobs
     * @return list<array<string,mixed>> */
    protected function runJobs(array $jobs, int $concurrency): array
    {
        $results = [];
        $promises = (function () use ($jobs) {
            foreach ($jobs as $index => $job) {
                $registration = $this->registrations[$job['webhookId']] ?? null;
                $retries = isset($job['deliveryKey']) ? 0 : ($registration['retryCount'] ?? 0);
                if (! $this->queued()) {
                    $job['deliveryKey'] ??= Uuid::uuid4()->toString();
                }
                yield $index => $this->attempt($job, 0, $retries);
            }
        })();
        (new EachPromise($promises, ['concurrency' => max(1, $concurrency), 'fulfilled' => function ($result, $index) use (&$results) {
            $results[$index] = $result;
        }, 'rejected' => static function ($error) {
            throw $error;
        }]))->promise()->wait();
        ksort($results);

        return array_values($results);
    }

    /** @param array<string,mixed> $job */
    private function attempt(array $job, int $attempt, int $retries): PromiseInterface
    {
        $registration = $this->registrations[$job['webhookId']] ?? null;
        $body = json_encode($job['payload'], JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_LINE_TERMINATORS);
        $start = hrtime(true);
        try {
            if (! $registration) {
                throw new RuntimeException('Unregistered webhook.');
            }
            $headers = ['content-type' => 'application/json', 'x-webhook-event' => $job['event']];
            if (isset($job['deliveryKey'])) {
                $headers['x-webhook-delivery-id'] = $job['deliveryKey'];
            }
            $headers[$this->config['signatureHeader'] ?? 'x-webhook-signature'] = hash_hmac('sha256', $body, $registration['secret']);
            $url = $registration['url'];
            $response = $this->client->requestAsync('POST', $url, ['headers' => array_replace($headers, $registration['headers']), 'body' => $body, 'http_errors' => false, 'timeout' => ($this->config['timeout'] ?? 30000) / 1000, 'allow_redirects' => false, 'proxy' => '', 'curl' => self::pinned($url)]);
        } catch (Throwable) {
            $response = Create::promiseFor(null);
        }

        return $response->then(static fn (?ResponseInterface $r) => $r?->getStatusCode() ?? 0, static fn () => 0)->then(function (int $status) use ($start, $job, $attempt, $retries) {
            $success = $status >= 200 && $status < 300;
            $duration = (int) round((hrtime(true) - $start) / 1e6);
            $webhookId = $job['webhookId'];
            $deliveryId = $this->queued() ? $job['id'] : Uuid::uuid4()->toString();
            $retry = ! $success && $attempt < $retries;
            if (! $this->queued() || ! $retry) {
                $this->deliveries[$deliveryId] = ['id' => $deliveryId, 'createdAt' => $this->queued() ? $job['createdAt'] : self::now()] + $job + compact('status', 'success', 'duration');
            }
            if ($retry) {
                $delay = $this->queued() ? min($this->config['maxDelay'] ?? 60000, ($this->config['baseDelay'] ?? 1000) * 2 ** $attempt) : ($this->config['retryDelay'] ?? 1000);
                usleep((int) max(0, $delay * 1000));

                return $this->attempt($job, $attempt + 1, $retries);
            }

            return compact('webhookId', 'deliveryId', 'status', 'success', 'duration');
        });
    }

    /** @return array<int,mixed> */
    private static function pinned(string $url): array
    {
        $parts = parse_url($url);
        $host = trim($parts['host'] ?? '', '[]');
        if (! filter_var($url, FILTER_VALIDATE_URL) || isset($parts['user']) || ! in_array($parts['scheme'] ?? '', ['http', 'https'], true) || str_contains($url, '\\')) {
            throw new RuntimeException('Invalid webhook URL.');
        }
        $literal = filter_var($host, FILTER_VALIDATE_IP);
        if (! $literal && preg_match('/^(?:0x[a-f0-9]+|[0-9]+)(?:\.(?:0x[a-f0-9]+|[0-9]+))*\.?$/iD', $host)) {
            throw new RuntimeException('Ambiguous address.');
        }
        $ips = $literal ? [$host] : gethostbynamel($host);
        if (! $ips) {
            throw new RuntimeException('Unresolved address.');
        }
        foreach ($ips as $ip) {
            if (! filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_GLOBAL_RANGE) || str_starts_with(strtolower($ip), '::') || (ip2long($ip) !== false && ip2long($ip) >= ip2long('224.0.0.0'))) {
                throw new RuntimeException('Private address.');
            }
        }
        $port = $parts['port'] ?? ($parts['scheme'] === 'https' ? 443 : 80);

        return [CURLOPT_PROXY => '', CURLOPT_FRESH_CONNECT => true, CURLOPT_RESOLVE => $literal ? [] : ["$host:$port:$ips[0]"]];
    }
}
