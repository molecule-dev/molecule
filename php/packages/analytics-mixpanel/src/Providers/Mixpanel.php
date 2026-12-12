<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Composer\InstalledVersions;
use Illuminate\Http\Client\Factory;

final readonly class Mixpanel implements Analytics
{
    public function __construct(private Factory $http, #[\SensitiveParameter] private ?string $token = null, private ?string $groupType = null, private string $host = 'api.mixpanel.com', private string $protocol = 'https') {}

    /** @param array<string,mixed> $payload */
    private function send(string $path, array $payload): void
    {
        $token = $this->token ?? env('MIXPANEL_TOKEN');
        if (! $token) {
            return;
        }
        if ($path === 'track') {
            $payload['properties']['token'] = $token;
            $payload['properties']['mp_lib'] = 'php';
            $payload['properties']['$lib_version'] = InstalledVersions::getPrettyVersion('molecule/api-analytics-mixpanel');
        } else {
            $payload['$token'] = $token;
        }
        $this->http->withoutRedirecting()->timeout(10)->post($this->protocol.'://'.$this->host.'/'.$path, [$payload])->throw();
    }

    public function identify(array $user): void
    {
        $traits = array_filter(['$email' => $user['email'] ?? null, '$name' => $user['name'] ?? null], 'is_string');
        $this->send('engage', ['$distinct_id' => $user['userId'], '$set' => (object) array_replace($traits, $user['traits'] ?? [])]);
    }

    public function track(array $event): void
    {
        $properties = ['distinct_id' => $event['userId'] ?? $event['anonymousId'] ?? null];
        if (isset($event['timestamp'])) {
            $properties['time'] = $event['timestamp']->getTimestamp();
        }
        $this->send('track', ['event' => $event['name'], 'properties' => array_replace(array_filter($properties, static fn ($v) => $v !== null), $event['properties'] ?? [])]);
    }

    public function page(array $page): void
    {
        $fields = [];
        foreach (['name', 'category', 'url', 'path', 'referrer'] as $name) {
            if (isset($page[$name])) {
                $fields['page_'.$name] = $page[$name];
            }
        }
        $this->track(['name' => 'Page View', 'properties' => array_replace($fields, $page['properties'] ?? [])] + $page);
    }

    public function group(string $groupId, array $traits = []): void
    {
        $this->send('groups', ['$group_key' => $this->groupType ?? env('MIXPANEL_GROUP_TYPE', 'company'), '$group_id' => $groupId, '$set' => (object) $traits]);
    }

    public function flush(): void
    {
        // Requests are delivered synchronously.
    }
}
