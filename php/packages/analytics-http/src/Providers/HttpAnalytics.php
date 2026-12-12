<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use Illuminate\Http\Client\Factory;
use RuntimeException;
use Throwable;

final readonly class HttpAnalytics implements Analytics
{
    /** @param null|Closure(Throwable):void $onError */
    public function __construct(private Factory $http, private ?string $url = null, private string $source = 'unknown', private ?Closure $onError = null, private int $timeoutMs = 5000) {}

    /** @param array<string,mixed> $event */
    private function emit(string $kind, array $event): void
    {
        $url = $this->url ?? env('MOLECULE_ANALYTICS_URL');
        if (! $url) {
            return;
        }
        try {
            $sentAt = now('UTC')->format('Y-m-d\TH:i:s.v\Z');
            $response = $this->http->withoutRedirecting()->withOptions(['timeout' => $this->timeoutMs / 1000])->post($url, ['kind' => $kind, 'source' => $this->source, 'sentAt' => $sentAt, 'event' => $event]);
            if (! $response->successful()) {
                throw new RuntimeException('analytics endpoint responded '.$response->status());
            }
        } catch (Throwable $error) {
            if ($this->onError) {
                ($this->onError)($error);
            }
        }
    }

    public function identify(array $user): void
    {
        $this->emit('identify', $user);
    }

    public function track(array $event): void
    {
        $this->emit('track', $event);
    }

    public function page(array $page): void
    {
        $this->emit('page', $page);
    }

    public function group(string $groupId, array $traits = []): void
    {
        $this->emit('group', func_num_args() > 1 ? compact('groupId', 'traits') : compact('groupId'));
    }

    public function flush(): void {}
}
