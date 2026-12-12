<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use Molecule\Bonds;
use Molecule\Core\ProcessLifecycleProvider;
use Throwable;

/**
 * @phpstan-type HealthcheckDeclaration array{intervalMs?:int|float,timeoutMs?:int|float}
 */
final class GracefulShutdown
{
    private const int HEALTHCHECK_MARGIN_MS = 2_000;

    private bool $stopping = false;

    private readonly object $server;

    private readonly ProcessLifecycleProvider $provider;

    private readonly ?int $drainTimeoutOverride;

    private readonly int $flipWaitMs;

    /** @var Closure(int):void */
    private readonly Closure $exit;

    private readonly ?object $logger;

    private readonly ?Bonds $bonds;

    /** @var array<string,string>|null */
    private readonly ?array $environment;

    /** @var list<int> */
    private array $installedSignals = [];

    /**
     * @param  array{
     *   server:object,
     *   provider:ProcessLifecycleProvider,
     *   drainTimeoutMs?:int,
     *   flipWaitMs?:int,
     *   exit?:Closure(int):void,
     *   signals?:list<string>,
     *   logger?:object,
     *   bonds?:Bonds,
     *   environment?:array<string,string>
     * }  $options
     */
    private function __construct(array $options)
    {
        $this->server = $options['server'];
        $this->provider = $options['provider'];
        $this->drainTimeoutOverride = $options['drainTimeoutMs'] ?? null;
        $this->logger = $options['logger'] ?? null;
        $this->bonds = $options['bonds'] ?? null;
        $this->environment = $options['environment'] ?? null;
        $this->exit = $options['exit'] ?? static function (int $code): void {
            exit($code);
        };

        $declaration = self::resolveHealthcheckDeclaration($this->bonds, $this->environment);
        $flipArgs = ['declaration' => $declaration];
        if (isset($options['flipWaitMs'])) {
            $flipArgs['flipWaitMs'] = $options['flipWaitMs'];
        }
        $this->flipWaitMs = (int) self::resolveFlipWaitMs($flipArgs, $this->bonds, $this->environment);
        $warning = self::checkHealthcheckConsistency([
            'declaration' => $declaration,
            'flipWaitMs' => $this->flipWaitMs,
        ]);
        if ($warning !== null && $this->logger !== null && is_callable([$this->logger, 'warn'])) {
            $this->logger->warn($warning);
        }

        if (function_exists('pcntl_signal') && isset($options['signals'])) {
            $map = [
                'SIGTERM' => defined('SIGTERM') ? SIGTERM : 15,
                'SIGINT' => defined('SIGINT') ? SIGINT : 2,
            ];
            foreach ($options['signals'] as $name) {
                $sig = $map[$name] ?? null;
                if ($sig !== null) {
                    pcntl_signal($sig, fn () => $this->stop($name));
                    $this->installedSignals[] = $sig;
                }
            }
        }
    }

    /**
     * @param  array{
     *   server:object,
     *   provider:ProcessLifecycleProvider,
     *   drainTimeoutMs?:int,
     *   flipWaitMs?:int,
     *   exit?:Closure(int):void,
     *   signals?:list<string>,
     *   logger?:object,
     *   bonds?:Bonds,
     *   environment?:array<string,string>
     * }  $options
     */
    public static function install(array $options): self
    {
        return new self($options);
    }

    /** @param array<string,string>|null $environment */
    public static function readLifecycleNumber(string $key, ?Bonds $bonds = null, ?array $environment = null): int|float|null
    {
        if ($bonds !== null) {
            try {
                $configProvider = $bonds->get('config');
                if (is_object($configProvider) && is_callable([$configProvider, 'get'])) {
                    $value = $configProvider->get($key);
                    if ($value !== null && trim((string) $value) !== '' && is_numeric(trim((string) $value))) {
                        $configured = self::parseNumber(trim((string) $value));
                        if ($configured !== null) {
                            return $configured;
                        }
                    }
                }
            } catch (Throwable) {
                // Fall through to environment.
            }
        }

        $raw = $environment !== null ? ($environment[$key] ?? null) : ($_ENV[$key] ?? (getenv($key) !== false ? getenv($key) : null));
        if (! is_string($raw) || trim($raw) === '' || ! is_numeric(trim($raw))) {
            return null;
        }

        return self::parseNumber(trim($raw));
    }

    /** @param array<string,string>|null $environment */
    public static function resolveLifecycleNumber(string $key, int|float $fallback, ?Bonds $bonds = null, ?array $environment = null): int|float
    {
        return self::readLifecycleNumber($key, $bonds, $environment) ?? $fallback;
    }

    /**
     * @param  array<string,string>|null  $environment
     * @return HealthcheckDeclaration
     */
    public static function resolveHealthcheckDeclaration(?Bonds $bonds = null, ?array $environment = null): array
    {
        $intervalMs = self::readLifecycleNumber('LB_HEALTHCHECK_INTERVAL_MS', $bonds, $environment);
        $timeoutMs = self::readLifecycleNumber('LB_HEALTHCHECK_TIMEOUT_MS', $bonds, $environment);
        $out = [];
        if ($intervalMs !== null) {
            $out['intervalMs'] = $intervalMs;
        }
        if ($timeoutMs !== null) {
            $out['timeoutMs'] = $timeoutMs;
        }

        return $out;
    }

    /** @param HealthcheckDeclaration $declaration */
    public static function derivedFlipWaitMs(array $declaration): int|float
    {
        if (! isset($declaration['intervalMs'])) {
            return 0;
        }

        return 3 * $declaration['intervalMs'] + ($declaration['timeoutMs'] ?? 0) + self::HEALTHCHECK_MARGIN_MS;
    }

    /**
     * @param  array{flipWaitMs?:int|float,declaration?:HealthcheckDeclaration}  $args
     * @param  array<string,string>|null  $environment
     */
    public static function resolveFlipWaitMs(array $args = [], ?Bonds $bonds = null, ?array $environment = null): int|float
    {
        if (array_key_exists('flipWaitMs', $args)) {
            return $args['flipWaitMs'];
        }
        $explicit = self::readLifecycleNumber('SHUTDOWN_LB_FLIP_WAIT_MS', $bonds, $environment);
        if ($explicit !== null) {
            return $explicit;
        }
        $derived = self::derivedFlipWaitMs($args['declaration'] ?? self::resolveHealthcheckDeclaration($bonds, $environment));
        if ($derived > 0) {
            return $derived;
        }
        $nodeEnv = $environment !== null ? ($environment['NODE_ENV'] ?? '') : ($_ENV['NODE_ENV'] ?? (getenv('NODE_ENV') ?: ''));

        return $nodeEnv === 'production' ? 5_000 : 0;
    }

    /** @param array{declaration:HealthcheckDeclaration,flipWaitMs:int|float} $args */
    public static function checkHealthcheckConsistency(array $args): ?string
    {
        $declaration = $args['declaration'];
        if (! isset($declaration['intervalMs'])) {
            return null;
        }
        $intervalMs = $declaration['intervalMs'];
        $timeout = $declaration['timeoutMs'] ?? 0;
        $requiredMs = 2 * $intervalMs + $timeout;
        if ($args['flipWaitMs'] >= $requiredMs) {
            return null;
        }
        $recommendedMs = 3 * $intervalMs + $timeout + self::HEALTHCHECK_MARGIN_MS;

        return "Load-balancer health check mismatch: the check runs every {$intervalMs}ms with a {$timeout}ms timeout, "
            ."so the proxy needs at least {$requiredMs}ms (2 x interval + timeout) to observe two failed checks, "
            ."but the shutdown flip window is only {$args['flipWaitMs']}ms. Requests will keep arriving after "
            ."/health/ready turns 503 and be refused. Fix: set SHUTDOWN_LB_FLIP_WAIT_MS={$recommendedMs} "
            .'(3 x interval + timeout + '.self::HEALTHCHECK_MARGIN_MS.'ms margin), or unset LB_HEALTHCHECK_INTERVAL_MS.';
    }

    public function stop(string $signal = 'SIGTERM'): void
    {
        if ($this->stopping) {
            $this->log('warn', "Second {$signal} during shutdown \u{2014} exiting immediately.");
            ($this->exit)(1);

            return;
        }
        $this->stopping = true;

        $drainTimeoutMs = $this->drainTimeoutOverride
            ?? (int) self::resolveLifecycleNumber('SHUTDOWN_TIMEOUT_MS', 25_000, $this->bonds, $this->environment);

        try {
            $this->provider->startDraining($signal);
            $this->log('info', "Draining before shutdown ({$signal}): {$this->provider->inFlightRequests()} request(s) in flight.");

            try {
                $this->provider->runDrainHooks($signal);
            } catch (Throwable $error) {
                $this->log('error', 'Drain hooks failed; the load-balancer flip window still runs.', ['error' => $error]);
            }

            if ($this->flipWaitMs > 0) {
                usleep($this->flipWaitMs * 1000);
            }

            try {
                if (is_callable([$this->server, 'closeIdleConnections'])) {
                    $this->server->closeIdleConnections();
                }
            } catch (Throwable $error) {
                $this->log('debug', 'closeIdleConnections after the flip window failed', ['error' => $error]);
            }

            try {
                if (is_callable([$this->server, 'close'])) {
                    $this->server->close(static function (): void {});
                }
            } catch (Throwable $error) {
                $this->log('debug', 'server.close() during shutdown failed', ['error' => $error]);
            }

            if (is_callable([$this->server, 'closeIdleConnections'])) {
                $this->server->closeIdleConnections();
            }

            $drained = $this->provider->waitForRequestsToDrain(max(0, $drainTimeoutMs));
            if (! $drained) {
                $this->log('warn', "Drain timed out after {$drainTimeoutMs}ms with {$this->provider->inFlightRequests()} request(s) still open \u{2014} closing connections.");
                if (is_callable([$this->server, 'closeAllConnections'])) {
                    $this->server->closeAllConnections();
                }
            }

            $report = $this->provider->runShutdownHooks($signal);
            $hookCount = count($report['hooks']);
            $this->log('info', "Shutdown complete ({$signal}) in {$report['durationMs']}ms; {$hookCount} hook(s) ran.");
        } catch (Throwable $error) {
            $this->log('error', 'Graceful shutdown failed; exiting with code 1.', ['error' => $error]);
            ($this->exit)(1);

            return;
        }

        ($this->exit)(0);
    }

    public function uninstall(): void
    {
        if (function_exists('pcntl_signal')) {
            foreach ($this->installedSignals as $sig) {
                pcntl_signal($sig, SIG_DFL);
            }
        }
        $this->installedSignals = [];
    }

    /** @param array<string,mixed> $context */
    private function log(string $level, string $message, array $context = []): void
    {
        if ($this->logger !== null && is_callable([$this->logger, $level])) {
            $this->logger->$level($message, $context);
        }
    }

    private static function parseNumber(string $raw): int|float|null
    {
        $float = (float) $raw;
        if (! is_finite($float)) {
            return null;
        }

        return floor($float) === $float && ! str_contains($raw, '.') && ! str_contains(strtolower($raw), 'e')
            ? (int) $raw
            : $float;
    }
}
