<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Closure;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Psr7\Uri;
use GuzzleHttp\Psr7\UriResolver;
use Psr\Http\Message\StreamInterface;
use Throwable;

/**
 * oEmbed 1.0 consumer with built-in provider registry, `<link>` JSON discovery,
 * HTML sanitization, DNS-aware SSRF guard, manual redirects, and optional cache.
 *
 * @phpstan-type ResolvedAddress array{address:string,family:int}
 * @phpstan-type OEmbedProvider array{name:string,match:string,endpoint:string}
 */
final class OEmbed
{
    public const string DEFAULT_USER_AGENT = 'Mozilla/5.0 (compatible; oEmbedBot/1.0)';

    /** @var array<string,true> */
    private const array VALID_TYPES = [
        'photo' => true,
        'video' => true,
        'link' => true,
        'rich' => true,
    ];

    /** @var list<OEmbedProvider> */
    private const array BUILTIN_PROVIDERS = [
        [
            'name' => 'YouTube',
            'match' => '/^https?:\/\/(?:www\.)?youtube\.com\/(?:watch\?|embed\/|shorts\/|playlist\?)/i',
            'endpoint' => 'https://www.youtube.com/oembed?format=json',
        ],
        [
            'name' => 'YouTube',
            'match' => '/^https?:\/\/youtu\.be\//i',
            'endpoint' => 'https://www.youtube.com/oembed?format=json',
        ],
        [
            'name' => 'Vimeo',
            'match' => '/^https?:\/\/(?:www\.)?vimeo\.com\/(?:\d+|channels\/|groups\/)/i',
            'endpoint' => 'https://vimeo.com/api/oembed.json',
        ],
        [
            'name' => 'Twitter',
            'match' => '/^https?:\/\/(?:www\.)?(?:twitter\.com|x\.com)\/[^\/]+\/status\/\d+/i',
            'endpoint' => 'https://publish.twitter.com/oembed?format=json',
        ],
        [
            'name' => 'SoundCloud',
            'match' => '/^https?:\/\/(?:www\.)?soundcloud\.com\//i',
            'endpoint' => 'https://soundcloud.com/oembed?format=json',
        ],
        [
            'name' => 'Spotify',
            'match' => '/^https?:\/\/open\.spotify\.com\/(?:track|album|artist|playlist|episode|show)\//i',
            'endpoint' => 'https://open.spotify.com/oembed',
        ],
        [
            'name' => 'CodePen',
            'match' => '/^https?:\/\/codepen\.io\/[^\/]+\/(?:pen|details|full)\//i',
            'endpoint' => 'https://codepen.io/api/oembed?format=json',
        ],
    ];

    /**
     * @param  (Closure(string):list<ResolvedAddress>)|null  $resolver
     */
    public function __construct(
        private readonly ?ClientInterface $http = null,
        private readonly ?Closure $resolver = null,
    ) {}

    // --- Providers ---

    /** @return list<OEmbedProvider> */
    public static function builtinProviders(): array
    {
        return self::BUILTIN_PROVIDERS;
    }

    /**
     * @param  list<OEmbedProvider>  $providers
     * @return OEmbedProvider|null
     */
    public static function findProvider(string $url, array $providers = []): ?array
    {
        foreach ($providers as $p) {
            if (@preg_match($p['match'], $url) === 1) {
                return $p;
            }
        }
        foreach (self::BUILTIN_PROVIDERS as $p) {
            if (preg_match($p['match'], $url) === 1) {
                return $p;
            }
        }

        return null;
    }

    /** @param OEmbedProvider $provider */
    public static function buildProviderEndpoint(
        array $provider,
        string $targetUrl,
        ?int $maxWidth = null,
        ?int $maxHeight = null,
    ): string {
        $sep = str_contains($provider['endpoint'], '?') ? '&' : '?';
        $params = ['url' => $targetUrl];
        if ($maxWidth !== null) {
            $params['maxwidth'] = (string) $maxWidth;
        }
        if ($maxHeight !== null) {
            $params['maxheight'] = (string) $maxHeight;
        }

        return $provider['endpoint'].$sep.http_build_query($params, '', '&', PHP_QUERY_RFC1738);
    }

    // --- Discovery & Sanitization ---

    public static function discoverOembedUrl(string $html, string $baseUrl): ?string
    {
        $head = self::getHeadRegion($html);
        if (preg_match('/<link\s[^>]*?type\s*=\s*["\']application\/json\+oembed["\'][^>]*>/i', $head, $tag) !== 1) {
            return null;
        }
        if (preg_match('/href\s*=\s*["\']([^"\']+)["\']/i', $tag[0], $hrefMatch) !== 1) {
            return null;
        }
        $href = trim(self::decodeEntities($hrefMatch[1]));
        if ($href === '') {
            return null;
        }
        $baseParsed = self::parseAbsoluteUrl($baseUrl);
        if ($baseParsed === null) {
            return null;
        }
        try {
            $resolved = (string) UriResolver::resolve(new Uri($baseParsed['url']), new Uri($href));

            return self::normalizeWhatwgUrl($resolved);
        } catch (Throwable) {
            return null;
        }
    }

    public static function sanitizeHtml(string $html): string
    {
        if ($html === '') {
            return '';
        }
        $out = $html;
        $out = preg_replace('/<script\b[^>]*>[\s\S]*?<\/script\s*>/i', '', $out) ?? $out;
        $out = preg_replace('/<script\b[^>]*\/?>/i', '', $out) ?? $out;
        $out = preg_replace('/\s+on[a-z]+\s*=\s*"[^"]*"/i', '', $out) ?? $out;
        $out = preg_replace("/\s+on[a-z]+\s*=\s*'[^']*'/i", '', $out) ?? $out;
        $out = preg_replace('/\s+on[a-z]+\s*=\s*[^\s>]+/i', '', $out) ?? $out;
        $out = preg_replace_callback(
            '/(\s(?:href|src)\s*=\s*)(["\'])\s*javascript:[^"\']*\2/i',
            static fn (array $m): string => $m[1].$m[2].'about:blank'.$m[2],
            $out,
        ) ?? $out;
        $out = preg_replace_callback(
            '/(\s(?:href|src)\s*=\s*)javascript:[^\s>]+/i',
            static fn (array $m): string => $m[1].'about:blank',
            $out,
        ) ?? $out;

        return $out;
    }

    // --- SSRF guards ---

    public static function isPrivateHost(string $hostname): bool
    {
        if ($hostname === '') {
            return true;
        }
        $host = strtolower($hostname);
        if (
            $host === 'localhost'
            || str_ends_with($host, '.localhost')
            || $host === 'broadcasthost'
            || str_ends_with($host, '.local')
            || str_ends_with($host, '.internal')
            || str_ends_with($host, '.intranet')
        ) {
            return true;
        }
        if (preg_match('/^\d{1,3}(?:\.\d{1,3}){3}$/D', $host) === 1) {
            return self::isPrivateIPv4($host);
        }
        $stripped = (str_starts_with($host, '[') && str_ends_with($host, ']')) ? substr($host, 1, -1) : $host;
        if (str_contains($stripped, ':')) {
            return self::isPrivateIPv6($stripped);
        }

        return false;
    }

    public static function isPrivateIPv4(string $ip): bool
    {
        $parts = explode('.', $ip);
        if (count($parts) !== 4) {
            return true;
        }
        $octets = [];
        foreach ($parts as $p) {
            if ($p === '' || ! ctype_digit($p)) {
                return true;
            }
            $n = (int) $p;
            if ($n < 0 || $n > 255) {
                return true;
            }
            $octets[] = $n;
        }
        [$a, $b] = $octets;
        if ($a === 0 || $a === 10 || $a === 127) {
            return true;
        }
        if ($a === 169 && $b === 254) {
            return true;
        }
        if ($a === 172 && $b >= 16 && $b <= 31) {
            return true;
        }
        if ($a === 192 && ($b === 168 || $b === 0)) {
            return true;
        }
        if ($a === 100 && $b >= 64 && $b <= 127) {
            return true;
        }
        if ($a === 198 && ($b === 18 || $b === 19)) {
            return true;
        }

        return $a >= 224;
    }

    public static function isPrivateIPv6(string $ip): bool
    {
        $lower = strtolower($ip);
        if ($lower === '::1' || $lower === '::') {
            return true;
        }
        if (
            str_starts_with($lower, 'fe8')
            || str_starts_with($lower, 'fe9')
            || str_starts_with($lower, 'fea')
            || str_starts_with($lower, 'feb')
        ) {
            return true;
        }
        if (str_starts_with($lower, 'fc') || str_starts_with($lower, 'fd')) {
            return true;
        }
        if (preg_match('/^::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/D', $lower, $m) === 1) {
            return self::isPrivateIPv4($m[1]);
        }
        if (preg_match('/^::(?:ffff:)?(?:0:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/D', $lower, $m) === 1) {
            $hi = (int) hexdec($m[1]);
            $lo = (int) hexdec($m[2]);

            return self::isPrivateIPv4(sprintf('%d.%d.%d.%d', $hi >> 8, $hi & 255, $lo >> 8, $lo & 255));
        }

        return str_starts_with($lower, '::ffff:');
    }

    public static function isPrivateAddress(string $ip): bool
    {
        return filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6) !== false
            ? self::isPrivateIPv6($ip)
            : self::isPrivateIPv4($ip);
    }

    public static function isIpLiteral(string $hostname): bool
    {
        $host = (str_starts_with($hostname, '[') && str_ends_with($hostname, ']')) ? substr($hostname, 1, -1) : $hostname;

        return filter_var($host, FILTER_VALIDATE_IP) !== false;
    }

    /** @param (callable(string):list<ResolvedAddress>)|null $dnsLookup */
    public static function hostResolvesToPrivate(string $hostname, ?callable $dnsLookup = null): bool
    {
        try {
            $records = $dnsLookup !== null ? $dnsLookup($hostname) : self::defaultLookup($hostname);
        } catch (Throwable) {
            return true;
        }
        if ($records === []) {
            return true;
        }
        foreach ($records as $record) {
            if (self::isPrivateAddress($record['address'])) {
                return true;
            }
        }

        return false;
    }

    /** @param (callable(string):list<ResolvedAddress>)|null $dnsLookup */
    public static function isHostBlocked(string $hostname, ?callable $dnsLookup = null): bool
    {
        if (self::isPrivateHost($hostname)) {
            return true;
        }
        if (self::isIpLiteral($hostname)) {
            return false;
        }

        return self::hostResolvesToPrivate($hostname, $dnsLookup);
    }

    /** @return array{url:string,protocol:string,hostname:string,port:?int} */
    public static function validateUrl(string $rawUrl, bool $allowPrivate): array
    {
        $parsed = self::parseAbsoluteUrl($rawUrl);
        if ($parsed === null) {
            throw new OEmbedError('invalid-url', "Invalid URL: {$rawUrl}", $rawUrl);
        }
        if ($parsed['protocol'] !== 'http:' && $parsed['protocol'] !== 'https:') {
            throw new OEmbedError('unsupported-protocol', "Unsupported URL protocol: {$parsed['protocol']}", $rawUrl);
        }
        if (! $allowPrivate && self::isPrivateHost($parsed['hostname'])) {
            throw new OEmbedError(
                'private-network-blocked',
                "Refusing to fetch private/loopback host: {$parsed['hostname']}",
                $rawUrl,
            );
        }

        return $parsed;
    }

    /** @return array<string,mixed> */
    public static function parseOembed(string $raw, string $sourceUrl): array
    {
        try {
            $parsed = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);
        } catch (Throwable) {
            throw new OEmbedError('invalid-oembed-payload', 'oEmbed payload is not valid JSON', $sourceUrl);
        }
        if (! is_array($parsed) || ($parsed !== [] && array_is_list($parsed))) {
            throw new OEmbedError('invalid-oembed-payload', 'oEmbed payload is not a JSON object', $sourceUrl);
        }

        $type = $parsed['type'] ?? null;
        if (! is_string($type) || ! isset(self::VALID_TYPES[$type])) {
            $shown = is_scalar($type) ? (string) $type : ($type === null ? 'undefined' : get_debug_type($type));
            throw new OEmbedError('invalid-oembed-payload', "oEmbed payload has invalid type: {$shown}", $sourceUrl);
        }

        $version = isset($parsed['version']) && is_string($parsed['version']) ? $parsed['version'] : '1.0';
        $result = $parsed;
        $result['type'] = $type;
        $result['version'] = $version;

        if (array_key_exists('html', $result)) {
            if (is_string($result['html'])) {
                $result['html'] = self::sanitizeHtml($result['html']);
            } else {
                unset($result['html']);
            }
        }

        foreach (['width', 'height', 'thumbnail_width', 'thumbnail_height', 'cache_age'] as $key) {
            if (isset($result[$key]) && is_string($result[$key]) && preg_match('/^\d+$/D', $result[$key]) === 1) {
                $result[$key] = (int) $result[$key];
            }
        }

        return $result;
    }

    // --- Fetch & top-level entry point ---

    /**
     * @param  array{userAgent?:string,timeoutMs?:int,maxBodyBytes?:int,maxRedirects?:int,allowPrivateNetworks?:bool,accept?:string,acceptedContentTypes?:list<string>,dnsLookup?:callable(string):list<ResolvedAddress>}  $options
     * @return array{body:string,finalUrl:string,contentType:string}
     */
    public function fetchText(string $inputUrl, array $options = []): array
    {
        $userAgent = $options['userAgent'] ?? self::DEFAULT_USER_AGENT;
        $timeoutMs = $options['timeoutMs'] ?? 5_000;
        $maxBodyBytes = $options['maxBodyBytes'] ?? 262_144;
        $maxRedirects = $options['maxRedirects'] ?? 5;
        $allowPrivate = ($options['allowPrivateNetworks'] ?? false) === true;
        $accept = $options['accept'] ?? '*/*';
        $accepted = isset($options['acceptedContentTypes']) ? array_map('strtolower', $options['acceptedContentTypes']) : null;
        $dnsLookup = $options['dnsLookup'] ?? $this->resolver;

        $validated = self::validateUrl($inputUrl, $allowPrivate);
        $currentUrl = $validated['url'];
        $redirects = 0;
        $client = $this->http ?? new Client;
        $deadline = microtime(true) + ($timeoutMs / 1000.0);

        while (true) {
            $hopParsed = self::validateUrl($currentUrl, $allowPrivate);
            $pinnedIp = null;
            if (! $allowPrivate) {
                $host = $hopParsed['hostname'];
                if (self::isPrivateHost($host)) {
                    throw new OEmbedError('private-network-blocked', "Refusing to fetch private/loopback host: {$host}", $currentUrl);
                }
                if (! self::isIpLiteral($host)) {
                    try {
                        $records = $dnsLookup !== null ? $dnsLookup($host) : self::defaultLookup($host);
                    } catch (Throwable) {
                        $records = [];
                    }
                    if ($records === []) {
                        throw new OEmbedError('private-network-blocked', "Refusing to fetch private/loopback host: {$host}", $currentUrl);
                    }
                    foreach ($records as $record) {
                        if (self::isPrivateAddress($record['address'])) {
                            throw new OEmbedError('private-network-blocked', "Refusing to fetch private/loopback host: {$host}", $currentUrl);
                        }
                    }
                    $pinnedIp = $records[0]['address'];
                }
            }

            $remaining = $deadline - microtime(true);
            if ($remaining <= 0) {
                throw new OEmbedError('timeout', "Request timed out after {$timeoutMs}ms", $currentUrl);
            }

            $reqOpts = [
                'allow_redirects' => false,
                'http_errors' => false,
                'timeout' => $remaining,
                'connect_timeout' => $remaining,
                'stream' => true,
                'headers' => [
                    'user-agent' => $userAgent,
                    'accept' => $accept,
                    'accept-language' => 'en;q=0.9, *;q=0.5',
                ],
            ];
            if ($this->http === null && $pinnedIp !== null) {
                $port = $hopParsed['port'] ?? ($hopParsed['protocol'] === 'https:' ? 443 : 80);
                $reqOpts['curl'] = [
                    CURLOPT_RESOLVE => ["{$hopParsed['hostname']}:{$port}:{$pinnedIp}"],
                ];
            }

            try {
                $response = $client->request('GET', $currentUrl, $reqOpts);
            } catch (ConnectException $e) {
                $msg = $e->getMessage();
                if (preg_match('/timed?\s*out|timeout|aborted/i', $msg) === 1) {
                    throw new OEmbedError('timeout', "Request timed out after {$timeoutMs}ms", $currentUrl, $e);
                }
                throw new OEmbedError('fetch-failed', "Fetch failed: {$msg}", $currentUrl, $e);
            } catch (Throwable $e) {
                $msg = $e->getMessage();
                if (preg_match('/timed?\s*out|timeout|aborted/i', $msg) === 1) {
                    throw new OEmbedError('timeout', "Request timed out after {$timeoutMs}ms", $currentUrl, $e);
                }
                throw new OEmbedError('fetch-failed', "Fetch failed: {$msg}", $currentUrl, $e);
            }

            $status = $response->getStatusCode();
            if ($status >= 300 && $status < 400) {
                $location = $response->hasHeader('Location') ? $response->getHeaderLine('Location') : '';
                if ($location === '') {
                    throw new OEmbedError('http-error', "HTTP {$status} without Location header", $currentUrl);
                }
                if ($redirects >= $maxRedirects) {
                    throw new OEmbedError('too-many-redirects', "Exceeded {$maxRedirects} redirects", $currentUrl);
                }
                try {
                    $nextUrl = self::normalizeWhatwgUrl((string) UriResolver::resolve(new Uri($currentUrl), new Uri($location)));
                } catch (Throwable) {
                    throw new OEmbedError('http-error', "Invalid redirect target: {$location}", $currentUrl);
                }
                self::validateUrl($nextUrl, $allowPrivate);
                $currentUrl = $nextUrl;
                $redirects++;

                continue;
            }

            if ($status < 200 || $status >= 300) {
                throw new OEmbedError('http-error', "HTTP {$status}", $currentUrl);
            }

            $rawCt = $response->hasHeader('Content-Type') ? $response->getHeaderLine('Content-Type') : '';
            $contentType = trim(strtolower(explode(';', $rawCt)[0]));
            if ($accepted !== null) {
                $ctAccepted = false;
                foreach ($accepted as $prefix) {
                    if (str_starts_with($contentType, $prefix)) {
                        $ctAccepted = true;
                        break;
                    }
                }
                if (! $ctAccepted) {
                    $shown = $contentType !== '' ? $contentType : '(none)';
                    throw new OEmbedError('unsupported-content-type', "Unsupported content-type: {$shown}", $currentUrl);
                }
            }

            $body = self::readTruncated($response->getBody(), $maxBodyBytes);

            return ['body' => $body, 'finalUrl' => $currentUrl, 'contentType' => $contentType];
        }
    }

    /**
     * @param  array{userAgent?:string,timeoutMs?:int,maxBodyBytes?:int,maxRedirects?:int,cache?:object,cacheTtlMs?:int,allowPrivateNetworks?:bool,providers?:list<OEmbedProvider>,maxWidth?:int,maxHeight?:int,dnsLookup?:callable(string):list<ResolvedAddress>}  $options
     * @return array<string,mixed>
     */
    public function oembed(string $url, array $options = []): array
    {
        $cache = $options['cache'] ?? null;
        if (is_object($cache) && method_exists($cache, 'get')) {
            /** @var array<string,mixed>|null $cached */
            $cached = $cache->get($url);
            if (is_array($cached)) {
                return $cached;
            }
        }

        $allowPrivate = ($options['allowPrivateNetworks'] ?? false) === true;
        self::validateUrl($url, $allowPrivate);

        $maxWidth = isset($options['maxWidth']) ? (int) $options['maxWidth'] : null;
        $maxHeight = isset($options['maxHeight']) ? (int) $options['maxHeight'] : null;

        $provider = self::findProvider($url, $options['providers'] ?? []);
        if ($provider !== null) {
            $endpointUrl = self::buildProviderEndpoint($provider, $url, $maxWidth, $maxHeight);
        } else {
            $htmlOpts = [
                'allowPrivateNetworks' => $allowPrivate,
                'maxBodyBytes' => $options['maxBodyBytes'] ?? 1_048_576,
                'accept' => 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
                'acceptedContentTypes' => ['text/html', 'application/xhtml+xml'],
            ];
            if (isset($options['userAgent'])) {
                $htmlOpts['userAgent'] = $options['userAgent'];
            }
            if (isset($options['timeoutMs'])) {
                $htmlOpts['timeoutMs'] = $options['timeoutMs'];
            }
            if (isset($options['maxRedirects'])) {
                $htmlOpts['maxRedirects'] = $options['maxRedirects'];
            }
            if (isset($options['dnsLookup'])) {
                $htmlOpts['dnsLookup'] = $options['dnsLookup'];
            }
            $html = $this->fetchText($url, $htmlOpts);

            $discovered = self::discoverOembedUrl($html['body'], $html['finalUrl']);
            if ($discovered === null) {
                throw new OEmbedError('no-oembed-endpoint', 'No oEmbed discovery link found on page', $url);
            }

            if ($maxWidth !== null || $maxHeight !== null) {
                $endpointUrl = self::appendQueryParams($discovered, [
                    ...($maxWidth !== null ? ['maxwidth' => (string) $maxWidth] : []),
                    ...($maxHeight !== null ? ['maxheight' => (string) $maxHeight] : []),
                ]);
            } else {
                $endpointUrl = $discovered;
            }
        }

        $jsonOpts = [
            'allowPrivateNetworks' => $allowPrivate,
            'accept' => 'application/json,*/*;q=0.1',
            'acceptedContentTypes' => ['application/json', 'text/javascript', 'application/javascript'],
        ];
        if (isset($options['userAgent'])) {
            $jsonOpts['userAgent'] = $options['userAgent'];
        }
        if (isset($options['timeoutMs'])) {
            $jsonOpts['timeoutMs'] = $options['timeoutMs'];
        }
        if (isset($options['maxBodyBytes'])) {
            $jsonOpts['maxBodyBytes'] = $options['maxBodyBytes'];
        }
        if (isset($options['maxRedirects'])) {
            $jsonOpts['maxRedirects'] = $options['maxRedirects'];
        }
        if (isset($options['dnsLookup'])) {
            $jsonOpts['dnsLookup'] = $options['dnsLookup'];
        }
        $json = $this->fetchText($endpointUrl, $jsonOpts);
        $response = self::parseOembed($json['body'], $endpointUrl);

        if (is_object($cache) && method_exists($cache, 'set')) {
            $cache->set($url, $response, $options['cacheTtlMs'] ?? 600_000);
        }

        return $response;
    }

    // --- Internal helpers ---

    private static function readTruncated(StreamInterface $stream, int $maxBytes): string
    {
        $out = '';
        $received = 0;
        while (! $stream->eof() && $received < $maxBytes) {
            $chunk = $stream->read(min(8192, $maxBytes - $received));
            if ($chunk === '') {
                break;
            }
            $out .= $chunk;
            $received += strlen($chunk);
        }

        return $out;
    }

    private static function getHeadRegion(string $html): string
    {
        if (preg_match('/<\/head\s*>/i', $html, $m, PREG_OFFSET_CAPTURE) === 1 && $m[0][1] > 0) {
            return substr($html, 0, $m[0][1]);
        }

        return strlen($html) > 262_144 ? substr($html, 0, 262_144) : $html;
    }

    private static function decodeEntities(string $raw): string
    {
        return str_replace(
            ['&amp;', '&lt;', '&gt;', '&quot;', '&#39;', '&apos;', '&nbsp;'],
            ['&', '<', '>', '"', "'", "'", ' '],
            $raw,
        );
    }

    /** @param array<string,string> $extra */
    private static function appendQueryParams(string $url, array $extra): string
    {
        $uri = new Uri($url);
        parse_str($uri->getQuery(), $existing);
        $params = [];
        foreach ($existing as $k => $v) {
            if (is_string($v)) {
                $params[(string) $k] = $v;
            }
        }
        foreach ($extra as $k => $v) {
            $params[$k] = $v;
        }

        return self::normalizeWhatwgUrl((string) $uri->withQuery(http_build_query($params, '', '&', PHP_QUERY_RFC1738)));
    }

    /** @return array{url:string,protocol:string,hostname:string,port:?int}|null */
    private static function parseAbsoluteUrl(string $rawUrl): ?array
    {
        $trimmed = trim($rawUrl);
        if ($trimmed === '' || preg_match('/^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/s', $trimmed, $m) !== 1) {
            return null;
        }
        $protocol = strtolower($m[1]).':';
        $rest = $m[2];
        if ($protocol !== 'http:' && $protocol !== 'https:') {
            return ['url' => $trimmed, 'protocol' => $protocol, 'hostname' => '', 'port' => null];
        }
        if (! str_starts_with($rest, '//')) {
            return null;
        }
        $afterSlashes = substr($rest, 2);
        $slashIdx = strcspn($afterSlashes, '/?#');
        $authority = substr($afterSlashes, 0, $slashIdx);
        if ($authority === '') {
            return null;
        }
        $atPos = strrpos($authority, '@');
        $hostPort = $atPos !== false ? substr($authority, $atPos + 1) : $authority;
        if ($hostPort === '') {
            return null;
        }
        $port = null;
        if (str_starts_with($hostPort, '[')) {
            $close = strpos($hostPort, ']');
            if ($close === false) {
                return null;
            }
            $hostname = strtolower(substr($hostPort, 0, $close + 1));
            $after = substr($hostPort, $close + 1);
            if ($after !== '') {
                if (! str_starts_with($after, ':')) {
                    return null;
                }
                $portStr = substr($after, 1);
                if (! ctype_digit($portStr) || (int) $portStr > 65535) {
                    return null;
                }
                $port = (int) $portStr;
            }
        } else {
            $colonPos = strrpos($hostPort, ':');
            if ($colonPos !== false) {
                $hostname = strtolower(substr($hostPort, 0, $colonPos));
                $portStr = substr($hostPort, $colonPos + 1);
                if ($portStr !== '' && (! ctype_digit($portStr) || (int) $portStr > 65535)) {
                    return null;
                }
                $port = $portStr !== '' ? (int) $portStr : null;
            } else {
                $hostname = strtolower($hostPort);
            }
        }
        if ($hostname === '' || preg_match('/\s/', $hostname) === 1) {
            return null;
        }

        return ['url' => self::normalizeWhatwgUrl($trimmed), 'protocol' => $protocol, 'hostname' => $hostname, 'port' => $port];
    }

    private static function normalizeWhatwgUrl(string $url): string
    {
        $uri = new Uri($url);
        $scheme = strtolower($uri->getScheme());
        $host = strtolower($uri->getHost());
        $port = $uri->getPort();
        if (($scheme === 'http' && $port === 80) || ($scheme === 'https' && $port === 443)) {
            $port = null;
        }
        $path = $uri->getPath();
        if (($scheme === 'http' || $scheme === 'https') && $path === '') {
            $path = '/';
        }
        $userInfo = $uri->getUserInfo();
        $out = $scheme.'://';
        if ($userInfo !== '') {
            $out .= $userInfo.'@';
        }
        $out .= $host;
        if ($port !== null) {
            $out .= ':'.$port;
        }
        $out .= $path;
        if ($uri->getQuery() !== '') {
            $out .= '?'.$uri->getQuery();
        }
        if ($uri->getFragment() !== '') {
            $out .= '#'.$uri->getFragment();
        }

        return $out;
    }

    /** @return list<ResolvedAddress> */
    private static function defaultLookup(string $hostname): array
    {
        $addrs = [];
        $records = @dns_get_record($hostname, DNS_A | DNS_AAAA);
        if (is_array($records)) {
            foreach ($records as $record) {
                if (isset($record['ip']) && is_string($record['ip'])) {
                    $addrs[] = ['address' => $record['ip'], 'family' => 4];
                } elseif (isset($record['ipv6']) && is_string($record['ipv6'])) {
                    $addrs[] = ['address' => $record['ipv6'], 'family' => 6];
                }
            }
        }
        if ($addrs === []) {
            $ips = @gethostbynamel($hostname);
            if (is_array($ips)) {
                foreach ($ips as $ip) {
                    $addrs[] = ['address' => $ip, 'family' => 4];
                }
            }
        }

        return $addrs;
    }
}
