<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use Illuminate\Http\Client\Factory;
use Illuminate\Http\Client\HttpClientException;

final class Axiom implements Analytics
{
    /** @var list<string> */
    private array $buffer = [];

    private int $bytes = 0;

    private int $queued = 0;

    private int $sent = 0;

    private int $dropped = 0;

    private bool $closed = false;

    public readonly bool $enabled;

    public readonly ?string $dataset;

    private readonly string $url;

    private readonly string $token;

    private readonly string $org;

    private readonly int $batchBytes;

    private readonly int $batchEvents;

    /** @param array{orgId?:string,edgeUrl?:string,stamp?:array<string,mixed>,service?:string,version?:string,region?:string,env?:string,maxBatchBytes?:int,maxBatchEvents?:int,maxQueueBytes?:int,maxQueueEvents?:int,maxRetries?:int,retryBaseMs?:int,timeoutMs?:int,beforeSend?:callable(array<string,mixed>):?array<string,mixed>} $options */
    public function __construct(private readonly Factory $http, #[\SensitiveParameter] ?string $token = null, ?string $dataset = null, private readonly array $options = [])
    {
        $this->token = trim($token ?? env('AXIOM_TOKEN', ''));
        $name = trim($dataset ?? env('AXIOM_DATASET', ''));
        $this->enabled = $this->token !== '' && $name !== '';
        $this->dataset = $this->enabled ? $name : null;
        $this->org = trim($options['orgId'] ?? env('AXIOM_ORG_ID', ''));
        $edge = rtrim(trim($options['edgeUrl'] ?? env('AXIOM_EDGE_URL', '')), '/');
        $encoded = strtr(rawurlencode($name), ['%21' => '!', '%27' => "'", '%28' => '(', '%29' => ')', '%2A' => '*']);
        $this->url = $edge !== '' ? $edge.'/v1/ingest/'.$encoded : 'https://api.axiom.co/v1/datasets/'.$encoded.'/ingest';
        $this->batchBytes = max(1024, $options['maxBatchBytes'] ?? 1000000);
        $this->batchEvents = max(1, min(10000, $options['maxBatchEvents'] ?? 500));
    }

    /** @param array<string,mixed> $fields
     * @return array<string,mixed> */
    private static function defined(array $fields): array
    {
        return array_filter($fields, static fn ($v) => $v !== '' && $v !== null);
    }

    /** @param array{level:string,message:string,fields?:mixed} $row */
    public function ingestLog(array $row): void
    {
        $this->emit('log', $row);
    }

    /** @param array<string,mixed> $fields */
    private function emit(string $kind, array $fields, ?DateTimeInterface $timestamp = null): void
    {
        if (! $this->enabled) {
            return;
        }
        if ($this->closed) {
            $this->dropped++;

            return;
        }
        try {
            $time = DateTimeImmutable::createFromInterface($timestamp ?? new DateTimeImmutable)->setTimezone(new DateTimeZone('UTC'));
            $stamp = ($this->options['stamp'] ?? []) + array_intersect_key($this->options, array_flip(['service', 'env', 'version', 'region'])) + ['env' => env('NODE_ENV')];
            $row = self::defined(['_time' => $time->format('Y-m-d\TH:i:s.v\Z'), 'kind' => $kind] + $fields) + self::defined($stamp);
            if ($kind === 'log' && $fields['message'] === '') {
                $row['message'] = '';
            }
            if (isset($this->options['beforeSend'])) {
                $row = ($this->options['beforeSend'])($row);
            }
            if ($row === null) {
                return;
            }
            $line = json_encode($row, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        } catch (\Throwable) {
            $this->dropped++;

            return;
        }
        $size = strlen($line) + 1;
        if ($size > $this->batchBytes || count($this->buffer) >= max(1, $this->options['maxQueueEvents'] ?? 10000) || $this->bytes + $size > max($this->batchBytes, $this->options['maxQueueBytes'] ?? 32000000)) {
            $this->dropped++;

            return;
        }
        $this->buffer[] = $line;
        $this->bytes += $size;
        $this->queued++;
        if (count($this->buffer) >= $this->batchEvents) {
            $this->flush();
        }
    }

    public function identify(array $user): void
    {
        $props = array_diff_key($user['traits'] ?? [], array_flip(['email', 'name'])) + array_intersect_key($user, array_flip(['email', 'name']));
        $this->emit('identify', ['event' => 'user.identified', 'userId' => $user['userId'], 'properties' => (object) self::defined($props)]);
    }

    public function track(array $event): void
    {
        $this->emit('track', ['event' => $event['name']] + array_intersect_key($event, array_flip(['userId', 'anonymousId', 'properties'])), $event['timestamp'] ?? null);
    }

    public function page(array $page): void
    {
        $keys = array_flip(['name', 'category', 'url', 'path', 'referrer']);
        $props = array_diff_key($page['properties'] ?? [], $keys) + array_intersect_key($page, $keys);
        $this->emit('page', ['event' => 'page.view', 'properties' => (object) self::defined($props)] + array_intersect_key($page, array_flip(['userId', 'anonymousId'])));
    }

    public function group(string $groupId, array $traits = []): void
    {
        $this->emit('group', ['event' => 'group', 'groupId' => $groupId, 'properties' => func_num_args() > 1 ? (object) $traits : null]);
    }

    /** @return array{queued:int,sent:int,dropped:int,pending:int} */
    public function stats(): array
    {
        return ['queued' => $this->queued, 'sent' => $this->sent, 'dropped' => $this->dropped, 'pending' => count($this->buffer)];
    }

    public function flush(): void
    {
        $this->drain(null);
    }

    public function shutdown(int $deadlineMs = 5000): void
    {
        $this->closed = true;
        $this->drain(microtime(true) + max(0, $deadlineMs) / 1000);
        $this->dropped += count($this->buffer);
        $this->buffer = [];
        $this->bytes = 0;
    }

    private function drain(?float $deadline): void
    {
        while ($this->buffer && ($deadline === null || microtime(true) < $deadline)) {
            $size = 0;
            $count = 0;
            foreach ($this->buffer as $line) {
                $next = strlen($line) + 1;
                if ($count >= $this->batchEvents || $size + $next > $this->batchBytes) {
                    break;
                }
                $size += $next;
                $count++;
            }
            $this->bytes -= $size;
            $body = implode("\n", array_splice($this->buffer, 0, $count));
            if (! $this->send($body, $count, $deadline)) {
                $this->dropped += $count;
                if ($deadline === null) {
                    return;
                }
            }
        }
    }

    private function send(string $body, int $count, ?float $deadline): bool
    {
        $retries = $deadline === null ? max(0, $this->options['maxRetries'] ?? 4) : 0;
        $base = max(1, $this->options['retryBaseMs'] ?? 500);
        for ($attempt = 0; $attempt <= $retries; $attempt++) {
            $timeout = max(100, $this->options['timeoutMs'] ?? 10000) / 1000;
            if ($deadline !== null) {
                $timeout = min($timeout, max(0.001, $deadline - microtime(true)));
            }
            $wait = $base * 2 ** $attempt;
            try {
                $request = $this->http->withoutRedirecting()->timeout($timeout)->withToken($this->token);
                if ($this->org !== '') {
                    $request->withHeaders(['X-Axiom-Org-Id' => $this->org]);
                }
                $response = $request->withBody($body, 'application/x-ndjson')->post($this->url);
                if ($response->successful()) {
                    $failed = $response->json('failed');
                    $lost = is_numeric($failed) ? min($count, max(0, (int) $failed)) : 0;
                    $this->sent += $count - $lost;
                    $this->dropped += $lost;

                    return true;
                }
                if ($response->status() !== 429 && ! $response->serverError()) {
                    return false;
                }
                $after = trim($response->header('Retry-After'));
                if ($after !== '' && in_array($response->status(), [429, 503], true)) {
                    $seconds = preg_match('/^\d+(\.\d+)?$/D', $after) ? (float) $after : (strtotime($after) ?: time()) - time();
                    $wait = max($base, min(60000, $seconds * 1000));
                }
            } catch (HttpClientException) {
                // Transport failures share the bounded retry budget with 5xx responses.
            }
            if ($attempt < $retries) {
                usleep((int) ($wait * 1000));
            }
        }

        return false;
    }
}
