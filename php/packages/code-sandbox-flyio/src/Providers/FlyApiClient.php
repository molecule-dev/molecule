<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use RuntimeException;
use Throwable;

final class FlyApiClient
{
    public const int DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

    public const int DEFAULT_ATTEMPTS = 4;

    public const int MAX_RETRY_DELAY_MS = 10_000;

    /** @var Closure(): ?string */
    private Closure $tokenResolver;

    private string $baseUrl;

    private int $timeoutMs;

    private ClientInterface $http;

    /** @var Closure(int): void */
    public readonly Closure $sleep;

    private ?Bonds $bonds;

    /**
     * @param  array{
     *   token?: string|(Closure(): ?string),
     *   baseUrl?: string,
     *   timeoutMs?: int,
     *   sleep?: Closure(int): void
     * }  $options
     */
    public function __construct(array $options = [], ?ClientInterface $http = null, ?Bonds $bonds = null)
    {
        $tokenOption = $options['token'] ?? null;
        if ($tokenOption instanceof Closure) {
            $this->tokenResolver = $tokenOption;
        } elseif (is_string($tokenOption)) {
            $this->tokenResolver = static fn (): string => $tokenOption;
        } else {
            $this->tokenResolver = static function (): ?string {
                $t1 = getenv('FLY_API_TOKEN');
                if (is_string($t1) && $t1 !== '') {
                    return $t1;
                }
                $t2 = getenv('FLY_ACCESS_TOKEN');

                return is_string($t2) && $t2 !== '' ? $t2 : null;
            };
        }

        $this->baseUrl = self::normalizeApiUrl($options['baseUrl'] ?? null);
        $this->timeoutMs = $options['timeoutMs'] ?? self::DEFAULT_REQUEST_TIMEOUT_MS;
        $this->http = $http ?? new Client(['http_errors' => false]);
        $this->sleep = $options['sleep'] ?? static function (int $ms): void {
            if ($ms > 0) {
                usleep($ms * 1000);
            }
        };
        $this->bonds = $bonds;
    }

    public static function isRetryableStatus(int $status): bool
    {
        return $status === 0 || $status === 429 || $status >= 500;
    }

    public static function retryDelayMs(int $attempt, ?string $retryAfter = null): int
    {
        if ($retryAfter !== null && $retryAfter !== '' && is_numeric($retryAfter)) {
            $seconds = (float) $retryAfter;
            if (is_finite($seconds) && $seconds >= 0) {
                return (int) min($seconds * 1000, self::MAX_RETRY_DELAY_MS);
            }
        }

        return (int) min(1000 * (2 ** max(0, $attempt - 1)), self::MAX_RETRY_DELAY_MS);
    }

    public static function normalizeApiUrl(?string $value): string
    {
        $raw = $value !== null ? trim($value) : '';
        if ($raw === '') {
            return 'https://api.machines.dev/v1';
        }
        $withoutSlash = rtrim($raw, '/');
        $parts = parse_url($withoutSlash);
        if (! is_array($parts) || ! isset($parts['scheme'], $parts['host']) || ! in_array($parts['scheme'], ['http', 'https'], true)) {
            throw new RuntimeException(sprintf('Invalid Fly API URL "%s" — expected an absolute URL.', $raw));
        }
        $path = $parts['path'] ?? '';
        if ($path === '' || $path === '/') {
            return "{$withoutSlash}/v1";
        }

        return $withoutSlash;
    }

    /**
     * @param  array{
     *   method?: string,
     *   body?: mixed,
     *   timeoutMs?: int,
     *   attempts?: int,
     *   nullOn?: list<int>,
     *   requireJson?: bool,
     *   retryStatuses?: list<int>,
     *   retryWhen?: Closure(FlyApiError): bool,
     *   reconcile?: Closure(FlyApiError): mixed
     * }  $options
     */
    public function request(string $path, array $options = []): mixed
    {
        $method = $options['method'] ?? 'GET';
        $attempts = $options['attempts'] ?? self::DEFAULT_ATTEMPTS;
        $token = ($this->tokenResolver)();
        if ($token === null || $token === '') {
            throw new RuntimeException(
                'No Fly API token — set FLY_API_TOKEN (or FLY_ACCESS_TOKEN), or pass config.apiToken.',
            );
        }

        $nullOn = $options['nullOn'] ?? [];
        $requireJson = $options['requireJson'] ?? false;
        $retryStatuses = $options['retryStatuses'] ?? [];
        $retryWhen = $options['retryWhen'] ?? null;
        $reconcile = $options['reconcile'] ?? null;
        $hasBody = array_key_exists('body', $options) && $options['body'] !== null;

        $lastError = null;
        for ($attempt = 1; $attempt <= $attempts; $attempt++) {
            $status = 0;
            $retryAfter = null;
            try {
                $headers = ['Authorization' => "Bearer {$token}"];
                $reqOpts = [
                    'timeout' => max(1.0, ($options['timeoutMs'] ?? $this->timeoutMs) / 1000.0),
                    'http_errors' => false,
                    'headers' => $headers,
                ];
                if ($hasBody) {
                    $reqOpts['headers']['Content-Type'] = 'application/json';
                    $reqOpts['body'] = json_encode($options['body'], JSON_THROW_ON_ERROR);
                }

                $response = $this->http->request($method, $this->baseUrl.$path, $reqOpts);
                $status = $response->getStatusCode();
                $retryAfterHeader = $response->getHeaderLine('retry-after');
                $retryAfter = $retryAfterHeader !== '' ? $retryAfterHeader : null;
                $text = (string) $response->getBody();

                if ($status >= 200 && $status < 300) {
                    if (trim($text) === '' && ! $requireJson) {
                        return null;
                    }
                    $decoded = json_decode($text, true);
                    if (json_last_error() !== JSON_ERROR_NONE) {
                        throw new FlyApiError($method, $path, $status, 'Invalid JSON response: '.substr($text, 0, 500));
                    }
                    if ($requireJson && $decoded === null) {
                        throw new FlyApiError($method, $path, $status, 'Invalid JSON response: '.substr($text, 0, 500));
                    }

                    return $decoded;
                }

                if (in_array($status, $nullOn, true)) {
                    return null;
                }
                $lastError = new FlyApiError($method, $path, $status, substr($text, 0, 500));
            } catch (FlyApiError $error) {
                throw $error;
            } catch (Throwable $error) {
                $lastError = new FlyApiError($method, $path, 0, $error->getMessage(), $error);
            }

            $extraRetry = in_array($status, $retryStatuses, true)
                && ($retryWhen === null || $retryWhen($lastError));
            $retryable = self::isRetryableStatus($status) || $extraRetry;

            if ($retryable && $reconcile !== null) {
                $recovered = $reconcile($lastError);
                if ($recovered !== null) {
                    return $recovered;
                }
            }

            if (! $retryable || $attempt === $attempts) {
                break;
            }

            $delay = self::retryDelayMs($attempt, $retryAfter);
            $this->log('warning', "Fly API transient failure on {$method} {$path} — retrying", [
                'attempt' => $attempt,
                'attempts' => $attempts,
                'status' => $status,
                'delay' => $delay,
            ]);
            ($this->sleep)($delay);
        }

        throw $lastError ?? new FlyApiError($method, $path, 0, 'unknown failure');
    }

    /**
     * @param  array<string, mixed>  $context
     */
    private function log(string $level, string $message, array $context = []): void
    {
        if ($this->bonds === null) {
            return;
        }
        $writer = $this->bonds->get('logger');
        if ($writer instanceof LogWriter) {
            match ($level) {
                'trace' => $writer->trace($message, $context),
                'debug' => $writer->debug($message, $context),
                'info' => $writer->info($message, $context),
                'error' => $writer->error($message, $context),
                default => $writer->warn($message, $context),
            };
        }
    }
}
