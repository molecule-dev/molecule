<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;
use Throwable;

final readonly class SandboxDeployRollout
{
    public const int DEFAULT_SANDBOX_READINESS_TIMEOUT_MS = 120_000;

    public const int DEFAULT_SANDBOX_READINESS_POLL_MS = 2_000;

    public static function sigtermNodeProcessesCommand(int $drainMs): string
    {
        $seconds = max(1, (int) ceil($drainMs / 1000));

        return implode("\n", [
            'for p in /proc/[0-9]*; do',
            '  c=$(tr "\\0" " " < "$p/cmdline" 2>/dev/null) || continue',
            '  case "$c" in',
            '    *node*) kill -TERM "${p#/proc/}" 2>/dev/null;;',
            '  esac',
            'done',
            'end=$(( $(date +%s) + '.$seconds.' ))',
            'while [ "$(date +%s)" -lt "$end" ]; do',
            '  alive=0',
            '  for p in /proc/[0-9]*; do',
            '    c=$(tr "\\0" " " < "$p/cmdline" 2>/dev/null) || continue',
            '    case "$c" in',
            '      *node*) alive=1;;',
            '    esac',
            '  done',
            '  [ "$alive" = 0 ] && break',
            '  sleep 1',
            'done',
            'exit 0',
        ]);
    }

    /** @param array<string,mixed> $instance */
    public static function probeSandboxReadiness(array $instance, int $timeoutMs = 5_000, ?ClientInterface $http = null): bool
    {
        $upstreamUrl = is_string($instance['upstreamUrl'] ?? null) ? $instance['upstreamUrl'] : '';
        if ($upstreamUrl === '') {
            return false;
        }
        $client = $http ?? new Client;
        $base = rtrim($upstreamUrl, '/');
        foreach (['/health/ready', '/health'] as $path) {
            try {
                $response = $client->request('GET', $base.$path, [
                    'http_errors' => false,
                    'timeout' => max(0.001, $timeoutMs / 1000.0),
                ]);
                $status = $response->getStatusCode();
                if ($status >= 200 && $status < 300) {
                    return true;
                }
                if ($path === '/health/ready' && ($status === 404 || $status === 405)) {
                    continue;
                }

                return false;
            } catch (Throwable) {
                return false;
            }
        }

        return false;
    }

    /**
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>
     */
    public static function createSandboxInstanceProvider(array $options, ?ClientInterface $http = null): array
    {
        $sandboxProvider = $options['provider'] ?? null;
        if (! is_object($sandboxProvider) && ! is_array($sandboxProvider)) {
            throw new RuntimeException('createSandboxInstanceProvider: provider is required');
        }
        $providerName = is_array($sandboxProvider)
            ? (string) ($sandboxProvider['name'] ?? '')
            : (string) ($sandboxProvider->name ?? '');

        $launch = is_callable($options['launch'] ?? null) ? Closure::fromCallable($options['launch']) : null;
        if ($launch === null) {
            throw new RuntimeException('createSandboxInstanceProvider: launch is required');
        }
        $customWaitReady = is_callable($options['waitReady'] ?? null) ? Closure::fromCallable($options['waitReady']) : null;
        $readinessProbe = is_callable($options['readinessProbe'] ?? null)
            ? Closure::fromCallable($options['readinessProbe'])
            : static fn (array $inst): bool => self::probeSandboxReadiness($inst, 5_000, $http);
        $defaultTimeoutMs = is_numeric($options['readinessTimeoutMs'] ?? null)
            ? (int) $options['readinessTimeoutMs']
            : self::DEFAULT_SANDBOX_READINESS_TIMEOUT_MS;
        $pollMs = max(1, is_numeric($options['readinessPollMs'] ?? null)
            ? (int) $options['readinessPollMs']
            : self::DEFAULT_SANDBOX_READINESS_POLL_MS);
        $drainCommand = $options['drainCommand'] ?? null;
        $join = is_callable($options['join'] ?? null) ? Closure::fromCallable($options['join']) : null;
        $leave = is_callable($options['leave'] ?? null) ? Closure::fromCallable($options['leave']) : null;

        $out = [
            'name' => "sandbox:{$providerName}",
            'create' => static function (int $index) use ($launch): array {
                /** @var array{sandbox:object|array<string,mixed>,upstreamUrl:string} $launched */
                $launched = $launch($index);
                $sandbox = $launched['sandbox'];
                $id = is_array($sandbox) ? (string) ($sandbox['id'] ?? '') : (string) ($sandbox->id ?? '');

                return [
                    'id' => $id,
                    'upstreamUrl' => $launched['upstreamUrl'],
                    'sandbox' => $sandbox,
                ];
            },
            'waitReady' => static function (array $instance, ?int $timeoutMs = null) use ($customWaitReady, $readinessProbe, $defaultTimeoutMs, $pollMs): bool {
                if ($customWaitReady !== null) {
                    return (bool) $customWaitReady($instance);
                }
                $budget = max(0, $timeoutMs ?? $defaultTimeoutMs);
                for ($waited = 0; $waited <= $budget; $waited += $pollMs) {
                    if ($readinessProbe($instance)) {
                        return true;
                    }
                    usleep($pollMs * 1000);
                }

                return false;
            },
            'isServing' => static fn (array $instance): bool => (bool) $readinessProbe($instance),
            'join' => static function (array $instance) use ($join): void {
                if ($join !== null) {
                    $join($instance);
                }
            },
            'leave' => static function (array $instance) use ($leave): void {
                if ($leave !== null) {
                    $leave($instance);
                }
            },
            'drain' => static function (array $instance, int $drainMs) use ($drainCommand): void {
                $sandbox = $instance['sandbox'] ?? null;
                if ($drainMs <= 0 || (! is_object($sandbox) && ! is_array($sandbox))) {
                    return;
                }
                $command = is_callable($drainCommand)
                    ? (string) $drainCommand($drainMs)
                    : (is_string($drainCommand) ? $drainCommand : self::sigtermNodeProcessesCommand($drainMs));
                $execOpts = ['timeout' => $drainMs + 15_000];
                if (is_array($sandbox)) {
                    $execFn = $sandbox['exec'] ?? null;
                    if (! is_callable($execFn)) {
                        throw new RuntimeException('Sandbox is missing exec');
                    }
                    $result = $execFn($command, $execOpts);
                } elseif (method_exists($sandbox, 'exec')) {
                    $result = $sandbox->exec($command, $execOpts);
                } else {
                    throw new RuntimeException('Sandbox is missing exec');
                }
                if (is_array($result) && (int) ($result['exitCode'] ?? 0) !== 0) {
                    $code = (int) $result['exitCode'];
                    $stderr = substr(trim((string) ($result['stderr'] ?? '')), 0, 200);
                    throw new RuntimeException("drain command exited {$code}: {$stderr}");
                }
            },
            'destroy' => static function (array $instance) use ($sandboxProvider): void {
                $id = (string) ($instance['id'] ?? '');
                if (is_array($sandboxProvider)) {
                    $destroyFn = $sandboxProvider['destroy'] ?? null;
                    if (is_callable($destroyFn)) {
                        $destroyFn($id);
                    }
                } elseif (method_exists($sandboxProvider, 'destroy')) {
                    $sandboxProvider->destroy($id);
                }
            },
        ];

        if (is_callable($options['list'] ?? null)) {
            $out['list'] = Closure::fromCallable($options['list']);
        }

        return $out;
    }
}
