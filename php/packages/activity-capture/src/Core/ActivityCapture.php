<?php

declare(strict_types=1);

namespace Molecule\Core;

use Illuminate\Http\Client\Factory;
use Molecule\Bonds;
use Molecule\Providers\HttpActivity;

final readonly class ActivityCapture
{
    public function __construct(private Bonds $registry, private Factory $http, private Logger $logger) {}

    public function setupActivityCapture(): void
    {
        if (! env('MOLECULE_ACTIVITY_URL')) {
            return;
        }
        $tee = env('MOLECULE_ACTIVITY_MODE') === 'tee';
        (new Activity($this->registry))->setSink(new HttpActivity($this->http, $this->logger));
        foreach (['email' => 'Email', 'sms' => 'Sms', 'push-notifications' => 'Push', 'webhook' => 'Webhook', 'channel' => 'Channel'] as $name => $class) {
            $provider = $this->registry->get($name);
            if (! $provider) {
                continue;
            }
            $wrapper = 'Molecule\\Providers\\'.$class.'Capture';
            if (! class_exists($wrapper)) {
                $this->logger->warn('Activity capture provider is unavailable.', ['category' => $name]);

                continue;
            }
            $this->registry->bond($name, new $wrapper($this->registry, $tee ? $provider : null));
        }
    }
}
