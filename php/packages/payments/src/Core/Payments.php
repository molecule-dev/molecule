<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Payments
{
    public const DEFAULT_PLAN_UPDATED_PATH = '/plan-updated';

    /** @param array<string,string>|null $environment */
    public function __construct(private ?array $environment = null) {}

    private function env(string $key): string
    {
        if ($this->environment !== null) {
            return $this->environment[$key] ?? '';
        }

        return $_ENV[$key] ?? (getenv($key) ?: '');
    }

    /** @return array{appOrigin:string,usingFallbackOrigin:bool} */
    public function resolveAppOrigin(): array
    {
        $port = (int) $this->env('PORT') ?: 4000;
        $origin = $this->env('APP_ORIGIN') ?: $this->env('ORIGIN');

        return ['appOrigin' => rtrim($origin ?: 'http://localhost:'.($port - 1000), '/'), 'usingFallbackOrigin' => $origin === ''];
    }

    private function path(string $path): string
    {
        return $path !== '' && ! str_starts_with($path, '/') ? '/'.$path : $path;
    }

    /** @param array{provider:string,sessionIdToken?:string} $options
     * @return array{successUrl:string,cancelUrl:string,appOrigin:string,usingFallbackOrigin:bool} */
    public function resolveCheckoutRedirectUrls(array $options): array
    {
        $origin = $this->resolveAppOrigin();
        $provider = strtr(rawurlencode($options['provider']), ['%21' => '!', '%2A' => '*', '%27' => "'", '%28' => '(', '%29' => ')']);
        $query = '?provider='.$provider.(! empty($options['sessionIdToken']) ? '&sessionId='.$options['sessionIdToken'] : '');
        $successUrl = $origin['appOrigin'].$this->path($this->env('PAYMENTS_PLAN_UPDATED_PATH') ?: self::DEFAULT_PLAN_UPDATED_PATH).$query;
        $cancelUrl = $origin['appOrigin'].$this->path($this->env('PAYMENTS_CHECKOUT_CANCEL_PATH'));

        return compact('successUrl', 'cancelUrl') + $origin;
    }

    public function resolveBillingPortalReturnUrl(?string $returnPath = null): string
    {
        $requested = $returnPath ?? '';
        $safe = str_starts_with($requested, '/') && ! str_starts_with($requested, '//') && ! str_contains($requested, '\\');

        return $this->resolveAppOrigin()['appOrigin'].($safe ? $requested : $this->path($this->env('PAYMENTS_BILLING_RETURN_PATH')));
    }

    public static function isActiveStatus(string $status): bool
    {
        return in_array($status, ['active', 'trialing'], true);
    }

    public static function isConfigNotConfiguredError(mixed $error): bool
    {
        $fields = is_object($error) ? get_object_vars($error) : $error;

        return is_array($fields) && ($fields['errorKey'] ?? null) === 'config.notConfigured' && (is_int($fields['statusCode'] ?? null) || is_float($fields['statusCode'] ?? null));
    }
}
