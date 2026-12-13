<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\ConnectTimeoutException;
use GuzzleHttp\Exception\NetworkTimeoutException;
use GuzzleHttp\Exception\ResponseTimeoutException;
use GuzzleHttp\Exception\TransferException;
use InvalidArgumentException;
use Molecule\Core\ClientContract;
use Molecule\Core\HttpError;

/**
 * `@molecule/api-http` client sending HTTP(S) requests through the molecule.dev egress relay.
 */
final class RelayClient implements ClientContract
{
    public const string RELAY_URL_ENV = 'MOLECULE_EGRESS_RELAY_URL';

    public const string RELAY_CREDENTIAL_ENV = 'MOLECULE_EGRESS_CREDENTIAL';

    public const int DEFAULT_MAX_REDIRECTS = 5;

    /** @var list<int> */
    public const array REDIRECT_STATUSES = [301, 302, 303, 307, 308];

    /** @var list<int> */
    public const array NULL_BODY_STATUSES = [101, 103, 204, 205, 304];

    /** @var list<string> */
    private const array RELAY_RESPONSE_HEADERS = [
        'x-relay-status',
        'x-relay-error',
        'access-control-allow-origin',
        'access-control-allow-methods',
        'access-control-allow-headers',
        'access-control-expose-headers',
        'access-control-max-age',
    ];

    /** @var list<string> */
    private const array BODY_HEADERS = ['content-type', 'content-length', 'content-encoding', 'content-language'];

    /** @var list<string> */
    private const array CROSS_ORIGIN_DROP = ['authorization', 'cookie', 'proxy-authorization'];

    /** @var array<int,string> */
    private const array STATUS_TEXT = [
        200 => 'OK',
        201 => 'Created',
        202 => 'Accepted',
        204 => 'No Content',
        206 => 'Partial Content',
        301 => 'Moved Permanently',
        302 => 'Found',
        303 => 'See Other',
        304 => 'Not Modified',
        307 => 'Temporary Redirect',
        308 => 'Permanent Redirect',
        400 => 'Bad Request',
        401 => 'Unauthorized',
        402 => 'Payment Required',
        403 => 'Forbidden',
        404 => 'Not Found',
        405 => 'Method Not Allowed',
        409 => 'Conflict',
        410 => 'Gone',
        413 => 'Content Too Large',
        415 => 'Unsupported Media Type',
        422 => 'Unprocessable Content',
        429 => 'Too Many Requests',
        500 => 'Internal Server Error',
        501 => 'Not Implemented',
        502 => 'Bad Gateway',
        503 => 'Service Unavailable',
        504 => 'Gateway Timeout',
    ];

    private readonly ?string $relayUrl;

    private readonly ?string $credential;

    private readonly int $maxRedirects;

    /** @var callable(string):bool|null */
    private readonly mixed $bypass;

    private readonly ClientInterface $transport;

    /**
     * @param  array{
     *   relayUrl?:string,
     *   credential?:string,
     *   maxRedirects?:int,
     *   bypass?:callable(string):bool
     * }  $options
     */
    public function __construct(array $options = [], ?ClientInterface $transport = null)
    {
        $this->relayUrl = $options['relayUrl'] ?? null;
        $this->credential = $options['credential'] ?? null;
        $this->maxRedirects = $options['maxRedirects'] ?? self::DEFAULT_MAX_REDIRECTS;
        $this->bypass = $options['bypass'] ?? null;
        $this->transport = $transport ?? new Client;
    }

    public static function statusTextFor(int $status): string
    {
        return self::STATUS_TEXT[$status] ?? '';
    }

    public static function authorizationFor(string $credential): string
    {
        $value = preg_replace('/^Basic\s+/i', '', trim($credential)) ?? trim($credential);
        $encoded = str_contains($value, ':') ? base64_encode($value) : $value;

        return 'Basic '.$encoded;
    }

    public static function isRelayEndpoint(string $url, string $relayUrl): bool
    {
        $a = parse_url($url);
        $b = parse_url($relayUrl);
        if (! is_array($a) || ! is_array($b)) {
            return false;
        }

        return self::originOf($a) === self::originOf($b)
            && rtrim((string) ($a['path'] ?? ''), '/') === rtrim((string) ($b['path'] ?? ''), '/');
    }

    /**
     * @param  array<string,string>  $headers
     * @return array<string,string>
     */
    public static function upstreamHeaders(array $headers): array
    {
        $out = [];
        foreach ($headers as $name => $value) {
            $lower = strtolower($name);
            if (! in_array($lower, self::RELAY_RESPONSE_HEADERS, true)) {
                $out[$lower] = $value;
            }
        }

        return $out;
    }

    /**
     * @return array{relayUrl:string,authorization:string}
     */
    public function resolveRelayConfig(): array
    {
        $envUrl = getenv(self::RELAY_URL_ENV);
        $envCred = getenv(self::RELAY_CREDENTIAL_ENV);
        $url = $this->relayUrl ?? (is_string($envUrl) && $envUrl !== '' ? $envUrl : null);
        $credential = $this->credential ?? (is_string($envCred) && $envCred !== '' ? $envCred : null);

        if ($url === null || $url === '') {
            throw new RelayError(
                'config',
                'No egress relay URL is configured. Set '.self::RELAY_URL_ENV.' or pass relayUrl.',
            );
        }
        if ($credential === null || $credential === '') {
            throw new RelayError(
                'config',
                'No egress credential is configured. Set '.self::RELAY_CREDENTIAL_ENV.' or pass credential.',
            );
        }
        $parsed = parse_url($url);
        if (! is_array($parsed) || empty($parsed['scheme']) || empty($parsed['host'])) {
            throw new RelayError('config', self::RELAY_URL_ENV.' is not a valid URL.');
        }

        return [
            'relayUrl' => $url,
            'authorization' => self::authorizationFor($credential),
        ];
    }

    /**
     * @param  array<string,mixed>  $options
     * @return array{status:int,statusText:string,headers:array<string,string>,data:mixed,request:array<string,mixed>}
     */
    public function request(string $url, array $options = []): array
    {
        $method = strtoupper((string) ($options['method'] ?? 'GET'));
        $baseUrl = (string) ($options['baseURL'] ?? '');
        $fullUrl = self::withParams($baseUrl !== '' ? $baseUrl.$url : $url, is_array($options['params'] ?? null) ? $options['params'] : null);
        $redirect = in_array($options['redirect'] ?? 'follow', ['manual', 'error', 'follow'], true)
            ? (string) ($options['redirect'] ?? 'follow')
            : 'follow';
        $responseType = (string) ($options['responseType'] ?? 'json');
        $timeoutMs = isset($options['timeout']) && is_numeric($options['timeout']) ? (float) $options['timeout'] : null;

        $requestInfo = array_merge($options, ['url' => $fullUrl]);

        /** @var array<string,string> $outgoing */
        $outgoing = [];
        $body = $options['body'] ?? null;
        $rawBody = null;
        if ($body !== null) {
            if (is_string($body)) {
                $rawBody = $body;
                $outgoing['content-type'] = 'application/json';
            } else {
                $rawBody = json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
                $outgoing['content-type'] = 'application/json';
            }
        }
        if (isset($options['headers']) && is_array($options['headers'])) {
            foreach ($options['headers'] as $name => $val) {
                $outgoing[strtolower((string) $name)] = (string) $val;
            }
        }

        try {
            $answer = $this->execute($fullUrl, $method, $outgoing, $rawBody, $redirect, $timeoutMs);
        } catch (RelayError $e) {
            $e->request = $requestInfo;
            throw $e;
        } catch (TransferException $e) {
            $timed = $e instanceof ConnectTimeoutException
                || $e instanceof NetworkTimeoutException
                || $e instanceof ResponseTimeoutException;
            if ($timed && $timeoutMs !== null) {
                throw new HttpError("Request timed out after {$timeoutMs}ms", $requestInfo, null, 'ETIMEDOUT', true, true);
            }
            $relayErr = new RelayError('unavailable', 'The egress relay could not be reached.', null, $e);
            $relayErr->request = $requestInfo;
            throw $relayErr;
        }

        $status = $answer['status'];
        $statusText = self::statusTextFor($status);
        $rawText = $answer['body'];

        if ($responseType === 'json') {
            if ($rawText === '') {
                $data = null;
            } else {
                $decoded = json_decode($rawText, true);
                $data = json_last_error() === JSON_ERROR_NONE ? $decoded : null;
            }
        } else {
            $data = $rawText;
        }

        $httpResponse = [
            'status' => $status,
            'statusText' => $statusText,
            'headers' => $answer['headers'],
            'data' => $data,
            'request' => $requestInfo,
        ];

        if ($status < 200 || $status >= 300) {
            throw new HttpError("HTTP {$status}: {$statusText}", $requestInfo, $httpResponse);
        }

        return $httpResponse;
    }

    /**
     * Low-level relay fetch returning `{status, statusText, headers, body, url, redirected}`.
     *
     * @param  array{method?:string,headers?:array<string,string>,body?:?string,redirect?:string,timeout?:int|float}  $init
     * @return array{status:int,statusText:string,headers:array<string,string>,body:string,url:string,redirected:bool}
     */
    public function relayFetch(string $url, array $init = []): array
    {
        $method = strtoupper($init['method'] ?? 'GET');
        $headers = [];
        foreach ($init['headers'] ?? [] as $k => $v) {
            $headers[strtolower($k)] = $v;
        }
        $body = $init['body'] ?? null;
        $redirect = $init['redirect'] ?? 'follow';
        $timeoutMs = isset($init['timeout']) ? (float) $init['timeout'] : null;

        return $this->execute($url, $method, $headers, $body, $redirect, $timeoutMs);
    }

    public function get(string $url, array $options = []): array
    {
        $options['method'] = 'GET';

        return $this->request($url, $options);
    }

    public function post(string $url, mixed $body = null, array $options = []): array
    {
        $options['method'] = 'POST';
        if (func_num_args() >= 2) {
            $options['body'] = $body;
        }

        return $this->request($url, $options);
    }

    public function put(string $url, mixed $body = null, array $options = []): array
    {
        $options['method'] = 'PUT';
        if (func_num_args() >= 2) {
            $options['body'] = $body;
        }

        return $this->request($url, $options);
    }

    public function patch(string $url, mixed $body = null, array $options = []): array
    {
        $options['method'] = 'PATCH';
        if (func_num_args() >= 2) {
            $options['body'] = $body;
        }

        return $this->request($url, $options);
    }

    public function delete(string $url, array $options = []): array
    {
        $options['method'] = 'DELETE';

        return $this->request($url, $options);
    }

    /**
     * @param  array<string,string>  $headers
     * @return array{status:int,statusText:string,headers:array<string,string>,body:string,url:string,redirected:bool}
     */
    private function execute(string $url, string $method, array $headers, ?string $body, string $redirect, ?float $timeoutMs): array
    {
        $parsed = parse_url($url);
        $scheme = is_array($parsed) ? strtolower((string) ($parsed['scheme'] ?? '')) : '';
        if ($scheme !== 'http' && $scheme !== 'https') {
            return $this->direct($url, $method, $headers, $body, $timeoutMs);
        }

        $config = $this->resolveRelayConfig();
        if (self::isRelayEndpoint($url, $config['relayUrl']) || ($this->bypass !== null && ($this->bypass)($url))) {
            return $this->direct($url, $method, $headers, $body, $timeoutMs);
        }

        if ($body !== null && ($method === 'GET' || $method === 'HEAD')) {
            throw new InvalidArgumentException('Request with GET/HEAD method cannot have body.');
        }

        $hopUrl = $url;
        $hopMethod = $method;
        $hopHeaders = $headers;
        $hopBody = $body;
        $redirected = false;

        for ($followed = 0; ; $followed++) {
            $answer = $this->sendHop($config, $hopUrl, $hopMethod, $hopHeaders, $hopBody, $timeoutMs);
            $location = $answer['headers']['location'] ?? null;

            if (! in_array($answer['status'], self::REDIRECT_STATUSES, true) || $location === null) {
                $nullBody = $hopMethod === 'HEAD' || in_array($answer['status'], self::NULL_BODY_STATUSES, true);

                return [
                    'status' => $answer['status'],
                    'statusText' => self::statusTextFor($answer['status']),
                    'headers' => $answer['headers'],
                    'body' => $nullBody ? '' : $answer['body'],
                    'url' => $hopUrl,
                    'redirected' => $redirected,
                ];
            }

            if ($redirect === 'manual') {
                return [
                    'status' => $answer['status'],
                    'statusText' => self::statusTextFor($answer['status']),
                    'headers' => $answer['headers'],
                    'body' => $answer['body'],
                    'url' => $hopUrl,
                    'redirected' => $redirected,
                ];
            }

            if ($redirect === 'error') {
                throw new RelayError(
                    'redirect',
                    "The server answered with a redirect (HTTP {$answer['status']}) and redirect is set to \"error\".",
                );
            }

            if ($followed >= $this->maxRedirects) {
                throw new RelayError('redirect', "Too many redirects (more than {$this->maxRedirects}).");
            }

            $nextUrl = self::resolveUrl($hopUrl, $location);
            $nextParsed = parse_url($nextUrl);
            if (! is_array($nextParsed) || empty($nextParsed['scheme'])) {
                throw new RelayError('redirect', 'The redirect location is not a valid URL.');
            }
            $nextScheme = strtolower($nextParsed['scheme']);
            if ($nextScheme !== 'http' && $nextScheme !== 'https') {
                throw new RelayError('redirect', "A redirect to a {$nextScheme}: URL cannot be followed.");
            }

            if (in_array($answer['status'], [301, 302, 303], true) && $hopMethod !== 'HEAD') {
                $hopMethod = 'GET';
                $hopBody = null;
                foreach (self::BODY_HEADERS as $h) {
                    unset($hopHeaders[$h]);
                }
            }

            $prevParsed = parse_url($hopUrl);
            if (! is_array($prevParsed) || self::originOf($prevParsed) !== self::originOf($nextParsed)) {
                foreach (self::CROSS_ORIGIN_DROP as $h) {
                    unset($hopHeaders[$h]);
                }
            }

            $hopUrl = $nextUrl;
            $redirected = true;
        }
    }

    /**
     * @param  array{relayUrl:string,authorization:string}  $config
     * @param  array<string,string>  $headers
     * @return array{status:int,headers:array<string,string>,body:string}
     */
    private function sendHop(array $config, string $url, string $method, array $headers, ?string $body, ?float $timeoutMs): array
    {
        ksort($headers);
        $payload = [
            'url' => $url,
            'method' => $method,
            'headers' => $headers === [] ? (object) [] : $headers,
        ];
        if ($body !== null) {
            $payload['bodyBase64'] = base64_encode($body);
        }

        $opts = [
            'headers' => [
                'content-type' => 'application/json',
                'authorization' => $config['authorization'],
            ],
            'body' => json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR),
            'allow_redirects' => false,
            'http_errors' => false,
        ];
        if ($timeoutMs !== null && $timeoutMs > 0) {
            $opts['timeout'] = $timeoutMs / 1000;
        }

        try {
            $response = $this->transport->request('POST', $config['relayUrl'], $opts);
        } catch (TransferException $e) {
            throw new RelayError('unavailable', 'The egress relay could not be reached.', null, $e);
        }

        $respHeaders = [];
        foreach ($response->getHeaders() as $k => $vals) {
            $respHeaders[strtolower($k)] = implode(', ', $vals);
        }

        if (($respHeaders['x-relay-error'] ?? null) === '1') {
            $text = (string) $response->getBody();
            $parsed = json_decode($text, true);
            $msg = is_array($parsed) && is_string($parsed['error'] ?? null) && $parsed['error'] !== ''
                ? $parsed['error']
                : (trim($text) !== '' ? trim($text) : "The egress relay refused the request (HTTP {$response->getStatusCode()}).");
            throw new RelayError('refused', $msg, $response->getStatusCode());
        }

        if ($response->getStatusCode() !== 200) {
            throw new RelayError(
                'unavailable',
                "The egress relay answered HTTP {$response->getStatusCode()} without a relay error; it may be down or the URL may be wrong.",
                $response->getStatusCode(),
            );
        }

        $statusHeader = $respHeaders['x-relay-status'] ?? null;
        if ($statusHeader === null || ! ctype_digit($statusHeader)) {
            throw new RelayError(
                'protocol',
                'The egress relay answered without a valid X-Relay-Status header; check that the relay URL points at the relay.',
                $response->getStatusCode(),
            );
        }
        $upstreamStatus = (int) $statusHeader;
        if ($upstreamStatus < 200 || $upstreamStatus > 599) {
            throw new RelayError(
                'protocol',
                'The egress relay answered without a valid X-Relay-Status header; check that the relay URL points at the relay.',
                $response->getStatusCode(),
            );
        }

        return [
            'status' => $upstreamStatus,
            'headers' => self::upstreamHeaders($respHeaders),
            'body' => (string) $response->getBody(),
        ];
    }

    /**
     * @param  array<string,string>  $headers
     * @return array{status:int,statusText:string,headers:array<string,string>,body:string,url:string,redirected:bool}
     */
    private function direct(string $url, string $method, array $headers, ?string $body, ?float $timeoutMs): array
    {
        $opts = [
            'headers' => $headers,
            'http_errors' => false,
        ];
        if ($body !== null) {
            $opts['body'] = $body;
        }
        if ($timeoutMs !== null && $timeoutMs > 0) {
            $opts['timeout'] = $timeoutMs / 1000;
        }
        $response = $this->transport->request($method, $url, $opts);
        $respHeaders = [];
        foreach ($response->getHeaders() as $k => $vals) {
            $respHeaders[strtolower($k)] = implode(', ', $vals);
        }

        return [
            'status' => $response->getStatusCode(),
            'statusText' => $response->getReasonPhrase() !== '' ? $response->getReasonPhrase() : self::statusTextFor($response->getStatusCode()),
            'headers' => $respHeaders,
            'body' => (string) $response->getBody(),
            'url' => $url,
            'redirected' => false,
        ];
    }

    /** @param array<string,mixed>|null $params */
    private static function withParams(string $url, ?array $params): string
    {
        if ($params === null || $params === []) {
            return $url;
        }
        $pairs = [];
        foreach ($params as $key => $value) {
            if ($value === null) {
                continue;
            }
            $str = is_bool($value) ? ($value ? 'true' : 'false') : (string) $value;
            $pairs[] = urlencode((string) $key).'='.urlencode($str);
        }
        if ($pairs === []) {
            return $url;
        }

        return $url.(str_contains($url, '?') ? '&' : '?').implode('&', $pairs);
    }

    /** @param array<string,mixed> $parts */
    private static function originOf(array $parts): string
    {
        $scheme = strtolower((string) ($parts['scheme'] ?? ''));
        $host = strtolower((string) ($parts['host'] ?? ''));
        $port = isset($parts['port']) ? (int) $parts['port'] : null;
        if (($scheme === 'http' && $port === 80) || ($scheme === 'https' && $port === 443)) {
            $port = null;
        }

        return $scheme.'://'.$host.($port !== null ? ':'.$port : '');
    }

    private static function resolveUrl(string $base, string $relative): string
    {
        if (preg_match('/^[a-zA-Z][a-zA-Z0-9+.-]*:/', $relative)) {
            return $relative;
        }
        $p = parse_url($base);
        if (! is_array($p) || empty($p['scheme']) || empty($p['host'])) {
            return $relative;
        }
        $origin = self::originOf($p);
        if (str_starts_with($relative, '//')) {
            return strtolower($p['scheme']).':'.$relative;
        }
        if (str_starts_with($relative, '/')) {
            return $origin.$relative;
        }
        $basePath = (string) ($p['path'] ?? '/');
        $dir = substr($basePath, 0, (int) strrpos($basePath, '/') + 1);

        return $origin.$dir.$relative;
    }
}
