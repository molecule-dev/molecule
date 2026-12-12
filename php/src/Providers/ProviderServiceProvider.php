<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\Factory;
use Illuminate\Support\ServiceProvider;
use Molecule\Bonds;
use Molecule\Contracts\EmailTransport;

final class ProviderServiceProvider extends ServiceProvider
{
    public function boot(Bonds $bonds, Factory $http): void
    {
        foreach ($this->app->make('config')->get('bonds', []) as $package) {
            $binding = match ($package) {
                '@molecule/api-cache-memcached' => ['cache', new Cache(Connections::memcached(...))],
                '@molecule/api-cache-redis' => ['cache', new Cache(Connections::redis(...))],
                '@molecule/api-queue-memory' => ['queue', new QueueProvider],
                '@molecule/api-queue-redis' => ['queue', new QueueProvider(Connections::redis(...))],
                '@molecule/api-analytics-axiom' => ['analytics', new Axiom($http)],
                '@molecule/api-analytics-mixpanel' => ['analytics', new Mixpanel($http)],
                '@molecule/api-emails-mailgun' => ['email', new Mailgun($http)],
                '@molecule/api-emails-sendgrid' => ['email', new SendGrid($http)],
                '@molecule/api-secrets-env' => ['secrets', new Environment],
                '@molecule/api-secrets-doppler' => ['secrets', new Doppler($http)],
                default => null,
            };
            if ($binding !== null) {
                [$category, $provider] = $binding;
                $bonds->bond($category, $provider);
                $this->app->instance('molecule.'.$category, $provider);
                $contract = match (true) {
                    $provider instanceof Analytics => Analytics::class,
                    $provider instanceof EmailTransport => EmailTransport::class,
                    $provider instanceof Secrets => Secrets::class,
                    default => $provider::class,
                };
                $this->app->instance($contract, $provider);
                if ($provider instanceof Analytics) {
                    $this->app->terminating($provider->flush(...));
                }

            }
        }
    }
}
