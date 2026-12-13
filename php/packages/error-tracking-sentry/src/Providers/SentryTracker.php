<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Sentry\ClientBuilder;
use Sentry\ClientInterface;
use Sentry\Severity;
use Sentry\State\Scope;
use Sentry\Transport\ResultStatus;
use Sentry\Transport\TransportInterface;

final class SentryTracker
{
    private ?ClientInterface $client = null;

    /** @var array<string,string>|null */
    private ?array $user = null;

    public function __construct(#[\SensitiveParameter] private readonly ?string $dsn = null, private readonly ?string $environment = null, private readonly ?string $tracesSampleRate = null, private readonly ?TransportInterface $transport = null) {}

    private function client(): ?ClientInterface
    {
        $dsn = $this->dsn ?? getenv('SENTRY_DSN');
        if (! $dsn) {
            return null;
        }
        if ($this->client) {
            return $this->client;
        }
        $options = ['dsn' => $dsn, 'default_integrations' => false, 'environment' => $this->environment ?: (getenv('SENTRY_ENVIRONMENT') ?: getenv('NODE_ENV') ?: null)];
        $rate = $this->tracesSampleRate ?? getenv('SENTRY_TRACES_SAMPLE_RATE');
        if (is_numeric($rate) && (float) $rate >= 0 && (float) $rate <= 1) {
            $options['traces_sample_rate'] = (float) $rate;
        }
        $builder = ClientBuilder::create($options);
        if ($this->transport) {
            $builder->setTransport($this->transport);
        }

        return $this->client = $builder->getClient();
    }

    /** @param array<string,string>|null $user */
    public function setUser(?array $user): void
    {
        if ($this->client()) {
            $this->user = $user ?? [];
        }
    }

    /** @param array<string,mixed> $context */
    private function scope(array $context): Scope
    {
        $scope = new Scope;
        $user = $context['user'] ?? $this->user;
        if ($user !== null) {
            $scope->setUser(array_filter(['id' => $user['id'] ?? null, 'email' => $user['email'] ?? null, 'username' => $user['username'] ?? null, 'ip_address' => $user['ipAddress'] ?? null], static fn ($v) => $v !== null));
        }
        foreach ($context['tags'] ?? [] as $key => $value) {
            $scope->setTag((string) $key, is_bool($value) ? ($value ? 'true' : 'false') : (string) $value);
        }
        $extra = $context['extra'] ?? [];
        if (isset($context['request'])) {
            $extra['request'] = $context['request'];
        }
        $scope->setExtras($extra);

        return $scope;
    }

    /** @param array<string,mixed> $context */
    public function captureMessage(string $message, string $level = 'info', array $context = []): ?string
    {
        $id = $this->client()?->captureMessage($message, new Severity($level), $this->scope($context));

        return $id === null ? null : (string) $id;
    }

    /** @param array<string,mixed> $context */
    public function captureException(mixed $error, array $context = []): ?string
    {
        $exception = $error instanceof \Throwable ? $error : new \RuntimeException(is_string($error) ? $error : get_debug_type($error));
        $id = $this->client()?->captureException($exception, $this->scope($context));

        return $id === null ? null : (string) $id;
    }

    public function flush(?int $timeoutMs = null): bool
    {
        return ! $this->client || $this->client->flush($timeoutMs)->getStatus() === ResultStatus::success();
    }
}
