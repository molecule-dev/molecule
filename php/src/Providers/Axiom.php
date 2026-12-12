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
    /** @var list<array<string,mixed>> */
    private array $buffer = [];

    public function __construct(private readonly Factory $http, private readonly ?string $token = null, private readonly ?string $dataset = null) {}

    /** @param array<string,mixed> $fields */
    private function emit(string $kind, array $fields, ?DateTimeInterface $timestamp = null): void
    {
        if (! ($this->token ?? env('AXIOM_TOKEN')) || ! ($this->dataset ?? env('AXIOM_DATASET'))) {
            return;
        }
        $time = DateTimeImmutable::createFromInterface($timestamp ?? new DateTimeImmutable)->setTimezone(new DateTimeZone('UTC'));
        $this->buffer[] = array_filter(['_time' => $time->format('Y-m-d\TH:i:s.v\Z'), 'kind' => $kind, 'env' => env('NODE_ENV')] + $fields, static fn ($v) => $v !== null && $v !== '');
        if (count($this->buffer) >= 100) {
            $this->flush();
        }
    }

    public function identify(array $user): void
    {
        $fields = array_intersect_key($user, array_flip(['email', 'name']));
        $this->emit('identify', ['event' => 'user.identified', 'userId' => $user['userId'], 'properties' => (object) ($fields + ($user['traits'] ?? []))]);
    }

    public function track(array $event): void
    {
        $this->emit('track', ['event' => $event['name']] + array_intersect_key($event, array_flip(['userId', 'anonymousId', 'properties'])), $event['timestamp'] ?? null);
    }

    public function page(array $page): void
    {
        $fields = array_intersect_key($page, array_flip(['name', 'category', 'url', 'path', 'referrer']));
        $this->emit('page', ['event' => 'page.view', 'properties' => (object) ($fields + ($page['properties'] ?? []))] + array_intersect_key($page, array_flip(['userId', 'anonymousId'])));
    }

    public function group(string $groupId, array $traits = []): void
    {
        $this->emit('group', ['event' => 'group', 'groupId' => $groupId, 'properties' => (object) $traits]);
    }

    public function flush(): void
    {
        if (! $this->buffer) {
            return;
        }
        $dataset = rawurlencode($this->dataset ?? env('AXIOM_DATASET'));
        $request = $this->http->withoutRedirecting()->timeout(10)->withToken($this->token ?? env('AXIOM_TOKEN'));
        if ($org = env('AXIOM_ORG_ID')) {
            $request->withHeaders(['X-Axiom-Org-Id' => $org]);
        }
        try {
            $request->post('https://api.axiom.co/v1/datasets/'.$dataset.'/ingest', $this->buffer)->throw();
        } catch (HttpClientException) {
            // A telemetry outage must not fail the application request or log event details.
            error_log('Axiom ingest request failed.');
        }
        $this->buffer = [];
    }
}
