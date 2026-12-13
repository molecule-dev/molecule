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
 * URL preview / Open Graph metadata scraper with DNS-aware SSRF protection,
 * manual per-hop redirect validation, content-type guard, body truncation, and optional caching.
 *
 * @phpstan-type ResolvedAddress array{address:string,family:int}
 * @phpstan-type LinkPreviewResult array{title?:string,description?:string,image?:string,siteName?:string,url:string,type?:string,oembedUrl?:string}
 */
final class LinkPreview
{
    public const string DEFAULT_USER_AGENT = 'Mozilla/5.0 (compatible; LinkPreviewBot/1.0)';

    /** @var list<string> */
    private const array DEFAULT_ACCEPTED_CONTENT_TYPES = ['text/html', 'application/xhtml+xml'];

    /**
     * @param  (Closure(string):list<ResolvedAddress>)|null  $resolver
     */
    public function __construct(
        private readonly ?ClientInterface $http = null,
        private readonly ?Closure $resolver = null,
    ) {}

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

        if (str_starts_with($lower, '::ffff:')) {
            return true;
        }

        return false;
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

    // --- URL validation & HTML parsing ---

    /** @return array{url:string,protocol:string,hostname:string,port:?int} */
    public static function validateUrl(string $rawUrl, bool $allowPrivate): array
    {
        $parsed = self::parseAbsoluteUrl($rawUrl);
        if ($parsed === null) {
            throw new LinkPreviewError('invalid-url', "Invalid URL: {$rawUrl}", $rawUrl);
        }
        if ($parsed['protocol'] !== 'http:' && $parsed['protocol'] !== 'https:') {
            throw new LinkPreviewError('unsupported-protocol', "Unsupported URL protocol: {$parsed['protocol']}", $rawUrl);
        }
        if (! $allowPrivate && self::isPrivateHost($parsed['hostname'])) {
            throw new LinkPreviewError(
                'private-network-blocked',
                "Refusing to fetch private/loopback host: {$parsed['hostname']}",
                $rawUrl,
            );
        }

        return $parsed;
    }

    public static function resolveUrl(?string $maybeRelative, string $baseUrl): ?string
    {
        if ($maybeRelative === null || $maybeRelative === '') {
            return null;
        }
        $baseParsed = self::parseAbsoluteUrl($baseUrl);
        if ($baseParsed === null) {
            return null;
        }
        try {
            $resolved = (string) UriResolver::resolve(new Uri($baseParsed['url']), new Uri($maybeRelative));

            return self::normalizeWhatwgUrl($resolved);
        } catch (Throwable) {
            return null;
        }
    }

    /** @return LinkPreviewResult */
    public static function parseHtml(string $html, string $finalUrl): array
    {
        $head = self::getHeadRegion($html);

        $ogTitle = self::getMetaContent($head, 'property', 'og:title');
        $twitterTitle = self::getMetaContent($head, 'name', 'twitter:title');
        $docTitle = self::getTitle($head);

        $ogDescription = self::getMetaContent($head, 'property', 'og:description');
        $twitterDescription = self::getMetaContent($head, 'name', 'twitter:description');
        $metaDescription = self::getMetaContent($head, 'name', 'description');

        $ogImage = self::getMetaContent($head, 'property', 'og:image')
            ?? self::getMetaContent($head, 'property', 'og:image:url')
            ?? self::getMetaContent($head, 'property', 'og:image:secure_url');
        $twitterImage = self::getMetaContent($head, 'name', 'twitter:image')
            ?? self::getMetaContent($head, 'name', 'twitter:image:src');

        $ogSiteName = self::getMetaContent($head, 'property', 'og:site_name');
        $ogType = self::getMetaContent($head, 'property', 'og:type');
        $oembedRaw = self::getOembedUrl($head);

        $siteName = $ogSiteName;
        if ($siteName === null) {
            $parsed = self::parseAbsoluteUrl($finalUrl);
            if ($parsed !== null) {
                $siteName = $parsed['hostname'];
            }
        }

        $title = $ogTitle ?? $twitterTitle ?? $docTitle;
        $description = $ogDescription ?? $twitterDescription ?? $metaDescription;
        $image = self::resolveUrl($ogImage ?? $twitterImage, $finalUrl);
        $oembedUrl = self::resolveUrl($oembedRaw, $finalUrl);

        $out = [];
        if ($title !== null) {
            $out['title'] = $title;
        }
        if ($description !== null) {
            $out['description'] = $description;
        }
        if ($image !== null) {
            $out['image'] = $image;
        }
        if ($siteName !== null) {
            $out['siteName'] = $siteName;
        }
        $out['url'] = $finalUrl;
        $out['type'] = $ogType ?? 'website';
        if ($oembedUrl !== null) {
            $out['oembedUrl'] = $oembedUrl;
        }

        return $out;
    }

    // --- Fetch + high-level entry point ---

    /**
     * @param  array{userAgent?:string,timeoutMs?:int,maxBodyBytes?:int,maxRedirects?:int,allowPrivateNetworks?:bool,acceptedContentTypes?:list<string>,dnsLookup?:callable(string):list<ResolvedAddress>}  $options
     * @return array{body:string,finalUrl:string}
     */
    public function fetchHtml(string $inputUrl, array $options = []): array
    {
        $userAgent = $options['userAgent'] ?? self::DEFAULT_USER_AGENT;
        $timeoutMs = $options['timeoutMs'] ?? 5_000;
        $maxBodyBytes = $options['maxBodyBytes'] ?? 1_048_576;
        $maxRedirects = $options['maxRedirects'] ?? 5;
        $allowPrivate = ($options['allowPrivateNetworks'] ?? false) === true;
        $accepted = array_map('strtolower', $options['acceptedContentTypes'] ?? self::DEFAULT_ACCEPTED_CONTENT_TYPES);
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
                    throw new LinkPreviewError('private-network-blocked', "Refusing to fetch private/loopback host: {$host}", $currentUrl);
                }
                if (! self::isIpLiteral($host)) {
                    try {
                        $records = $dnsLookup !== null ? $dnsLookup($host) : self::defaultLookup($host);
                    } catch (Throwable) {
                        $records = [];
                    }
                    if ($records === []) {
                        throw new LinkPreviewError('private-network-blocked', "Refusing to fetch private/loopback host: {$host}", $currentUrl);
                    }
                    foreach ($records as $record) {
                        if (self::isPrivateAddress($record['address'])) {
                            throw new LinkPreviewError('private-network-blocked', "Refusing to fetch private/loopback host: {$host}", $currentUrl);
                        }
                    }
                    $pinnedIp = $records[0]['address'];
                }
            }

            $remaining = $deadline - microtime(true);
            if ($remaining <= 0) {
                throw new LinkPreviewError('timeout', "Request timed out after {$timeoutMs}ms", $currentUrl);
            }

            $reqOpts = [
                'allow_redirects' => false,
                'http_errors' => false,
                'timeout' => $remaining,
                'connect_timeout' => $remaining,
                'stream' => true,
                'headers' => [
                    'user-agent' => $userAgent,
                    'accept' => 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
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
                    throw new LinkPreviewError('timeout', "Request timed out after {$timeoutMs}ms", $currentUrl, $e);
                }
                throw new LinkPreviewError('fetch-failed', "Fetch failed: {$msg}", $currentUrl, $e);
            } catch (Throwable $e) {
                $msg = $e->getMessage();
                if (preg_match('/timed?\s*out|timeout|aborted/i', $msg) === 1) {
                    throw new LinkPreviewError('timeout', "Request timed out after {$timeoutMs}ms", $currentUrl, $e);
                }
                throw new LinkPreviewError('fetch-failed', "Fetch failed: {$msg}", $currentUrl, $e);
            }

            $status = $response->getStatusCode();
            if ($status >= 300 && $status < 400) {
                $location = $response->hasHeader('Location') ? $response->getHeaderLine('Location') : '';
                if ($location === '') {
                    throw new LinkPreviewError('http-error', "HTTP {$status} without Location header", $currentUrl);
                }
                if ($redirects >= $maxRedirects) {
                    throw new LinkPreviewError('too-many-redirects', "Exceeded {$maxRedirects} redirects", $currentUrl);
                }
                $nextUrl = self::resolveUrl($location, $currentUrl);
                if ($nextUrl === null) {
                    throw new LinkPreviewError('http-error', "Invalid redirect target: {$location}", $currentUrl);
                }
                self::validateUrl($nextUrl, $allowPrivate);
                $currentUrl = $nextUrl;
                $redirects++;

                continue;
            }

            if ($status < 200 || $status >= 300) {
                throw new LinkPreviewError('http-error', "HTTP {$status}", $currentUrl);
            }

            $rawCt = $response->hasHeader('Content-Type') ? $response->getHeaderLine('Content-Type') : '';
            $contentType = trim(strtolower(explode(';', $rawCt)[0]));
            $ctAccepted = false;
            if ($contentType !== '') {
                foreach ($accepted as $prefix) {
                    if (str_starts_with($contentType, $prefix)) {
                        $ctAccepted = true;
                        break;
                    }
                }
            }
            if (! $ctAccepted) {
                $shown = $contentType !== '' ? $contentType : '(none)';
                throw new LinkPreviewError('unsupported-content-type', "Unsupported content-type: {$shown}", $currentUrl);
            }

            $body = self::readTruncated($response->getBody(), $maxBodyBytes);

            return ['body' => $body, 'finalUrl' => $currentUrl];
        }
    }

    /**
     * @param  array{userAgent?:string,timeoutMs?:int,maxBodyBytes?:int,maxRedirects?:int,cache?:object,cacheTtlMs?:int,allowPrivateNetworks?:bool,acceptedContentTypes?:list<string>,dnsLookup?:callable(string):list<ResolvedAddress>}  $options
     * @return LinkPreviewResult
     */
    public function getLinkPreview(string $url, array $options = []): array
    {
        $cache = $options['cache'] ?? null;
        if (is_object($cache) && method_exists($cache, 'get')) {
            /** @var LinkPreviewResult|null $cached */
            $cached = $cache->get($url);
            if (is_array($cached)) {
                return $cached;
            }
        }

        $fetched = $this->fetchHtml($url, $options);
        $preview = self::parseHtml($fetched['body'], $fetched['finalUrl']);

        if (is_object($cache) && method_exists($cache, 'set')) {
            $cache->set($url, $preview, $options['cacheTtlMs'] ?? 600_000);
        }

        return $preview;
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

    private static function decodeEntities(string $raw): string
    {
        $out = str_replace(
            ['&amp;', '&lt;', '&gt;', '&quot;', '&#39;', '&apos;', '&nbsp;'],
            ['&', '<', '>', '"', "'", "'", ' '],
            $raw,
        );
        $out = preg_replace_callback('/&#(\d+);/', static function (array $m): string {
            $cp = (int) $m[1];

            return $cp >= 0 && $cp <= 0x10FFFF ? mb_chr($cp, 'UTF-8') : $m[0];
        }, $out) ?? $out;
        $out = preg_replace_callback('/&#x([0-9a-f]+);/i', static function (array $m): string {
            $cp = (int) hexdec($m[1]);

            return $cp >= 0 && $cp <= 0x10FFFF ? mb_chr($cp, 'UTF-8') : $m[0];
        }, $out) ?? $out;

        return $out;
    }

    private static function getHeadRegion(string $html): string
    {
        if (preg_match('/<\/head\s*>/i', $html, $m, PREG_OFFSET_CAPTURE) === 1 && $m[0][1] > 0) {
            return substr($html, 0, $m[0][1]);
        }

        return strlen($html) > 262_144 ? substr($html, 0, 262_144) : $html;
    }

    private static function getMetaContent(string $head, string $attrName, string $attrValue): ?string
    {
        $escaped = preg_quote($attrValue, '/');
        $re1 = '/<meta\s[^>]*?'.$attrName.'\s*=\s*["\']'.$escaped.'["\'][^>]*?content\s*=\s*["\']([^"\']*)["\']/i';
        $re2 = '/<meta\s[^>]*?content\s*=\s*["\']([^"\']*)["\'][^>]*?'.$attrName.'\s*=\s*["\']'.$escaped.'["\']/i';

        if (preg_match($re1, $head, $m1) === 1 && $m1[1] !== '') {
            return trim(self::decodeEntities($m1[1]));
        }
        if (preg_match($re2, $head, $m2) === 1 && $m2[1] !== '') {
            return trim(self::decodeEntities($m2[1]));
        }

        return null;
    }

    private static function getTitle(string $head): ?string
    {
        if (preg_match('/<title[^>]*>([\s\S]*?)<\/title>/i', $head, $m) !== 1 || $m[1] === '') {
            return null;
        }
        $decoded = trim(self::decodeEntities($m[1]));

        return $decoded !== '' ? $decoded : null;
    }

    private static function getOembedUrl(string $head): ?string
    {
        if (preg_match('/<link\s[^>]*?type\s*=\s*["\']application\/json\+oembed["\'][^>]*>/i', $head, $tag) !== 1) {
            return null;
        }
        if (preg_match('/href\s*=\s*["\']([^"\']+)["\']/i', $tag[0], $href) !== 1) {
            return null;
        }
        $decoded = trim(self::decodeEntities($href[1]));

        return $decoded !== '' ? $decoded : null;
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
        $tail = substr($afterSlashes, $slashIdx);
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

        $normalized = self::normalizeWhatwgUrl($trimmed);

        return ['url' => $normalized, 'protocol' => $protocol, 'hostname' => $hostname, 'port' => $port];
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
