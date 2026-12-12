<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\Factory;
use Molecule\Core\ActivitySink;
use Molecule\Core\Logger;
use Throwable;

final readonly class HttpActivity implements ActivitySink
{
    public function __construct(private Factory $http, private Logger $logger, private ?string $url = null, private ?string $token = null, private ?string $appId = null) {}

    public function record(array $event): void
    {
        $url = $this->url ?? env('MOLECULE_ACTIVITY_URL');
        if (! $url) {
            $this->logger->debug('[activity] no activity URL configured (MOLECULE_ACTIVITY_URL); skipping POST');

            return;
        }
        $token = $this->token ?? env('MOLECULE_VAULT_TOKEN');
        $app = $this->appId ?? env('MOLECULE_APP_ID');
        try {
            $request = $this->http->withoutRedirecting()->timeout(10);
            if ($token) {
                $request->withToken($token);
            }
            if ($app) {
                $request->withHeaders(['X-Molecule-App-Id' => $app]);
            }
            $response = $request->post($url, $event);
            if (! $response->successful()) {
                $this->logger->warn('[activity] POST '.explode('?', $url, 2)[0].' failed: '.$response->status().' '.$response->reason());
            }
        } catch (Throwable $error) {
            $this->logger->warn('[activity] failed to POST activity event:', $error::class);
        }
    }
}
