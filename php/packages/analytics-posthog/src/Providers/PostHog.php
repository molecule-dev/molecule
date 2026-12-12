<?php

declare(strict_types=1);

namespace Molecule\Providers;

use PostHog\Client;

final readonly class PostHog implements Analytics
{
    private Client $client;

    private string $groupType;

    public function __construct(?Client $client = null, ?string $groupType = null, #[\SensitiveParameter] ?string $apiKey = null, ?string $host = null, int $flushAt = 20, int $flushInterval = 10000)
    {
        $key = $apiKey ?? env('POSTHOG_API_KEY', '');
        $this->client = $client ?? new Client($key, ['host' => $host ?? env('POSTHOG_HOST', 'https://us.i.posthog.com'), 'batch_size' => $flushAt, 'flush_interval_seconds' => $flushInterval / 1000]);
        $this->groupType = $groupType ?? env('POSTHOG_GROUP_TYPE', 'company');
    }

    public function identify(array $user): void
    {
        $fields = array_intersect_key($user, ['email' => true, 'name' => true]);
        $this->client->identify(['distinctId' => $user['userId'], 'properties' => array_replace($fields, $user['traits'] ?? [])]);
    }

    public function track(array $event): void
    {
        $message = ['distinctId' => $event['userId'] ?? $event['anonymousId'] ?? 'anonymous', 'event' => $event['name']];
        if (isset($event['properties'])) {
            $message['properties'] = $event['properties'];
        }
        if (isset($event['timestamp'])) {
            $timestamp = $event['timestamp'];
            $message['timestamp'] = $timestamp instanceof \DateTimeInterface ? \DateTimeImmutable::createFromInterface($timestamp)->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z') : $timestamp;
        }
        $this->client->capture($message);
    }

    public function page(array $page): void
    {
        $properties = [];
        foreach (['url' => '$current_url', 'path' => '$pathname', 'referrer' => '$referrer', 'name' => 'page_name', 'category' => 'page_category'] as $name => $key) {
            if (isset($page[$name])) {
                $properties[$key] = $page[$name];
            }
        }
        $this->client->capture(['distinctId' => $page['userId'] ?? $page['anonymousId'] ?? 'anonymous', 'event' => '$pageview', 'properties' => array_replace($properties, $page['properties'] ?? [])]);
    }

    public function group(string $groupId, array $traits = []): void
    {
        $this->client->groupIdentify(['groupType' => $this->groupType, 'groupKey' => $groupId, 'properties' => $traits]);
    }

    public function reset(): void {}

    public function flush(): void
    {
        $this->client->flush();
    }

    public function shutdown(): void
    {
        $this->client->shutdown();
    }
}
