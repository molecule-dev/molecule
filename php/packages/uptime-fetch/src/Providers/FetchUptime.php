<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Exception\GuzzleException;
use GuzzleHttp\Psr7\Uri;
use GuzzleHttp\Psr7\UriResolver;
use GuzzleHttp\TransferStats;
use InvalidArgumentException;
use Molecule\Core\PublicIp;
use Molecule\Core\Uptime;
use Molecule\Core\UptimeProvider;
use Psr\Http\Message\StreamInterface;
use Psr\Http\Message\UriInterface;
use Throwable;

/**
 * @phpstan-import-type UptimeProbeResult from UptimeProvider
 * @phpstan-import-type UptimeTlsInfo from UptimeProvider
 */
final readonly class FetchUptime implements UptimeProvider
{
    private const array ECHOED_HEADERS = ['content-type', 'server', 'content-length', 'location'];

    private const array REDIRECT_STATUSES = [301, 302, 303, 307, 308];

    private bool $allowPrivate;

    private string $userAgent;

    /** @var Closure(string):(?array{address:string,family:int}) */
    private Closure $resolveHost;

    private ClientInterface $client;

    /** @var (Closure():int)|null */
    private ?Closure $clock;

    /**
     * @param  array{
     *   allowPrivateTargets?:bool,
     *   userAgent?:string,
     *   resolve?:Closure(string):(?array{address:string,family:int}),
     *   now?:Closure():int
     * }  $config
     */
    public function __construct(array $config = [], ?ClientInterface $client = null)
    {
        $this->allowPrivate = ($config['allowPrivateTargets'] ?? false) === true;
        $this->userAgent = $config['userAgent'] ?? 'molecule-uptime-probe/1.0 (@molecule/api-uptime-fetch)';
        $this->resolveHost = $config['resolve'] ?? PublicIp::resolvePublicAddress(...);
        $this->clock = $config['now'] ?? null;
        $this->client = $client ?? new Client;
    }

    /**
     * @param  array<string,mixed>  $spec
     * @return UptimeProbeResult
     */
    public function probe(array $spec): array
    {
        $checked = Uptime::validateProbeSpec($spec);
        if (! $checked['ok']) {
            throw new InvalidArgumentException($checked['message']);
        }
        $normalized = $checked['spec'];
        $startedAt = $this->nowMs();
        $deadline = $startedAt + $normalized['timeoutMs'];

        $method = $normalized['method'];
        $current = new Uri($normalized['url']);
        $redirects = 0;

        for (; ;) {
            $remaining = $deadline - $this->nowMs();
            if ($remaining <= 0) {
                return $this->downResult(
                    $normalized['url'],
                    $method,
                    $current,
                    $redirects,
                    "Timed out after {$normalized['timeoutMs']}ms.",
                );
            }

            $hostname = strtolower($current->getHost());
            $bareHost = trim($hostname, '[]');
            $curlOptions = [
                CURLOPT_PROXY => '',
                CURLOPT_FRESH_CONNECT => true,
            ];

            if (! $this->allowPrivate) {
                try {
                    $verified = ($this->resolveHost)($bareHost);
                } catch (Throwable) {
                    $verified = null;
                }
                if ($verified === null) {
                    return $this->downResult(
                        $normalized['url'],
                        $method,
                        $current,
                        $redirects,
                        "\"{$hostname}\" does not resolve to a public address \u{2014} refused.",
                    );
                }
                $port = $current->getPort() ?? ($current->getScheme() === 'https' ? 443 : 80);
                if (filter_var($bareHost, FILTER_VALIDATE_IP) === false) {
                    $curlOptions[CURLOPT_RESOLVE] = ["{$bareHost}:{$port}:{$verified['address']}"];
                }
                $curlOptions[CURLOPT_IPRESOLVE] = $verified['family'] === 6 ? CURL_IPRESOLVE_V6 : CURL_IPRESOLVE_V4;
            }

            if ($current->getScheme() === 'https') {
                $curlOptions[CURLOPT_CERTINFO] = true;
            }

            /** @var list<array<string,mixed>>|null $certInfo */
            $certInfo = null;
            $requestOptions = [
                'allow_redirects' => false,
                'http_errors' => false,
                'stream' => true,
                'timeout' => max(0.001, $remaining / 1000),
                'connect_timeout' => max(0.001, $remaining / 1000),
                'headers' => [
                    'Host' => self::hostHeaderFor($current),
                    'User-Agent' => $this->userAgent,
                    'Accept' => '*/*',
                    'Connection' => 'close',
                ],
                'curl' => $curlOptions,
                'on_stats' => static function (TransferStats $stats) use (&$certInfo): void {
                    $handlerStats = $stats->getHandlerStats();
                    if (isset($handlerStats['certinfo']) && is_array($handlerStats['certinfo'])) {
                        $certInfo = array_values($handlerStats['certinfo']);
                    }
                },
            ];

            try {
                $response = $this->client->request($method, self::formatUrl($current), $requestOptions);
            } catch (ConnectException $error) {
                $message = $this->isTimeoutError($error)
                    ? "Timed out after {$normalized['timeoutMs']}ms."
                    : ($error->getMessage() !== '' ? $error->getMessage() : 'request failed');

                return $this->downResult($normalized['url'], $method, $current, $redirects, $message);
            } catch (GuzzleException $error) {
                $message = $error->getMessage() !== '' ? $error->getMessage() : 'request failed';

                return $this->downResult($normalized['url'], $method, $current, $redirects, $message);
            }

            $statusCode = $response->getStatusCode();
            $location = $response->getHeaderLine('Location');

            if (
                in_array($statusCode, self::REDIRECT_STATUSES, true)
                && $location !== ''
                && $redirects < Uptime::LIMITS['maxRedirects']
            ) {
                $response->getBody()->close();

                if (preg_match('/[\x00-\x1F\x7F]/', $location) === 1 || trim($location) === '') {
                    return $this->downResult(
                        $normalized['url'],
                        $method,
                        $current,
                        $redirects,
                        "Redirect to an invalid URL: \"{$location}\".",
                    );
                }

                try {
                    $parsedLocation = new Uri($location);
                    $next = UriResolver::resolve($current, $parsedLocation);
                } catch (Throwable) {
                    return $this->downResult(
                        $normalized['url'],
                        $method,
                        $current,
                        $redirects,
                        "Redirect to an invalid URL: \"{$location}\".",
                    );
                }

                $nextScheme = strtolower($next->getScheme());
                if ($nextScheme !== 'http' && $nextScheme !== 'https') {
                    return $this->downResult(
                        $normalized['url'],
                        $method,
                        $current,
                        $redirects,
                        "Redirect to a non-http(s) URL ({$nextScheme}:) \u{2014} refused.",
                    );
                }
                if ($next->getHost() === '') {
                    return $this->downResult(
                        $normalized['url'],
                        $method,
                        $current,
                        $redirects,
                        "Redirect to an invalid URL: \"{$location}\".",
                    );
                }

                if ($statusCode === 303 && $method === 'HEAD') {
                    $method = 'GET';
                }
                $redirects += 1;
                $current = $next;

                continue;
            }

            $now = $this->nowMs();
            try {
                if ($method === 'HEAD') {
                    $response->getBody()->close();
                    $body = ['bytes' => 0, 'text' => ''];
                } else {
                    $body = self::readBody($response->getBody());
                }
            } catch (Throwable $error) {
                $reason = $error->getMessage() !== '' ? $error->getMessage() : 'request failed';

                return $this->downResult(
                    $normalized['url'],
                    $method,
                    $current,
                    $redirects,
                    "Response body failed to read: {$reason}",
                );
            }

            $latencyMs = max(0, $this->nowMs() - $startedAt);
            $headers = [];
            foreach ($response->getHeaders() as $name => $values) {
                $lower = strtolower($name);
                if (in_array($lower, self::ECHOED_HEADERS, true) && isset($values[0])) {
                    $headers[$lower] = implode(', ', $values);
                }
            }

            $expectTextMatched = array_key_exists('expectText', $normalized)
                ? str_contains($body['text'], $normalized['expectText'])
                : null;

            $observation = [
                'httpStatus' => $statusCode,
                'latencyMs' => $latencyMs,
            ];
            if ($expectTextMatched !== null) {
                $observation['expectTextMatched'] = $expectTextMatched;
            }

            $verdict = Uptime::deriveProbeStatus($observation, $normalized);
            $tls = $current->getScheme() === 'https' ? self::extractTlsInfo($certInfo, $now) : null;

            $result = [
                'status' => $verdict['status'],
                'checkedAt' => $this->isoNow(),
                'url' => $normalized['url'],
                'method' => $method,
            ];
            if ($redirects > 0) {
                $result['finalUrl'] = self::formatUrl($current);
            }
            $result['redirects'] = $redirects;
            $result['httpStatus'] = $statusCode;
            $result['latencyMs'] = $latencyMs;
            if ($tls !== null) {
                $result['tls'] = $tls;
            }
            if ($headers !== []) {
                $result['headers'] = $headers;
            }
            $result['bodyBytesRead'] = $body['bytes'];
            if ($expectTextMatched !== null) {
                $result['expectTextMatched'] = $expectTextMatched;
            }
            if (isset($verdict['message'])) {
                $result['message'] = $verdict['message'];
            }

            return $result;
        }
    }

    /**
     * @param  'GET'|'HEAD'  $method
     * @return UptimeProbeResult
     */
    private function downResult(string $url, string $method, UriInterface $current, int $redirects, string $message): array
    {
        $result = [
            'status' => 'down',
            'checkedAt' => $this->isoNow(),
            'url' => $url,
            'method' => $method,
        ];
        if ($redirects > 0) {
            $result['finalUrl'] = self::formatUrl($current);
            $result['redirects'] = $redirects;
        }
        $result['message'] = $message;

        return $result;
    }

    /** @return array{bytes:int,text:string} */
    private static function readBody(StreamInterface $stream): array
    {
        $max = Uptime::LIMITS['maxBodyBytes'];
        $chunks = '';
        $total = 0;

        while (! $stream->eof() && $total < $max) {
            $chunk = $stream->read(min(8192, $max - $total));
            if ($chunk === '') {
                break;
            }
            $chunks .= $chunk;
            $total += strlen($chunk);
        }
        $stream->close();

        if ($total > $max) {
            $chunks = substr($chunks, 0, $max);
            $total = $max;
        }

        return ['bytes' => $total, 'text' => $chunks];
    }

    private static function hostHeaderFor(UriInterface $uri): string
    {
        $host = strtolower($uri->getHost());
        $port = $uri->getPort();
        if ($port === null) {
            return $host;
        }
        if (($uri->getScheme() === 'https' && $port === 443) || ($uri->getScheme() === 'http' && $port === 80)) {
            return $host;
        }

        return "{$host}:{$port}";
    }

    private static function formatUrl(UriInterface $uri): string
    {
        if ($uri->getPath() === '') {
            $uri = $uri->withPath('/');
        }

        return (string) $uri;
    }

    private function isTimeoutError(ConnectException $error): bool
    {
        if (is_callable([$error, 'getHandlerContext'])) {
            $context = $error->getHandlerContext();
            if (is_array($context) && ($context['errno'] ?? null) === CURLE_OPERATION_TIMEDOUT) {
                return true;
            }
        }

        return stripos($error->getMessage(), 'timed out') !== false;
    }

    /**
     * @param  list<array<string,mixed>>|null  $certInfo
     * @return UptimeTlsInfo|null
     */
    private static function extractTlsInfo(?array $certInfo, int $nowMs): ?array
    {
        if ($certInfo === null || $certInfo === []) {
            return null;
        }
        $leaf = $certInfo[0];
        $expireRaw = $leaf['Expire date'] ?? null;
        if (! is_string($expireRaw) || $expireRaw === '') {
            return null;
        }
        try {
            $validTo = new DateTimeImmutable($expireRaw, new DateTimeZone('UTC'));
        } catch (Throwable) {
            return null;
        }

        $info = [];
        if (isset($leaf['Subject']) && is_string($leaf['Subject']) && preg_match('/CN\s*=\s*([^,\/]+)/', $leaf['Subject'], $m) === 1) {
            $info['subject'] = trim($m[1]);
        }
        if (isset($leaf['Issuer']) && is_string($leaf['Issuer']) && preg_match('/(?:^|[,\/]\s*)O\s*=\s*([^,\/]+)/', $leaf['Issuer'], $m) === 1) {
            $info['issuer'] = trim($m[1]);
        }
        $validToMs = ((int) $validTo->format('U')) * 1000 + (int) $validTo->format('v');
        $info['validTo'] = $validTo->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
        $info['daysRemaining'] = (int) floor(($validToMs - $nowMs) / 86_400_000);

        return $info;
    }

    private function nowMs(): int
    {
        return $this->clock !== null ? ($this->clock)() : (int) floor(microtime(true) * 1000);
    }

    private function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
