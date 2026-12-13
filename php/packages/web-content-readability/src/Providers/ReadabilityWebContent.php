<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DOMDocument;
use DOMElement;
use DOMNode;
use DOMText;
use DOMXPath;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use InvalidArgumentException;
use Molecule\Core\PublicIp;
use Psr\Http\Message\StreamInterface;
use RuntimeException;

final class ReadabilityWebContent
{
    /** @var array{maxContentChars:int,maxLinks:int,maxLinkTextChars:int,maxHtmlChars:int} */
    public const array WEB_CONTENT_LIMITS = [
        'maxContentChars' => 500_000,
        'maxLinks' => 200,
        'maxLinkTextChars' => 200,
        'maxHtmlChars' => 2_000_000,
    ];

    /** @var array{maxUrlChars:int,maxFetchBytes:int,maxRedirects:int} */
    public const array FETCH_LIMITS = [
        'maxUrlChars' => 2048,
        'maxFetchBytes' => 3 * 1024 * 1024,
        'maxRedirects' => 20,
    ];

    public const string PRIVATE_TARGET = 'This URL points at a private, loopback or link-local address, so it was not read. Pass `allowPrivateNetworks: true` to the provider to read pages inside your own network.';

    private readonly int $timeoutMs;

    private readonly int $maxFetchBytes;

    private readonly string $userAgent;

    private readonly bool $allowPrivateNetworks;

    /**
     * @param  array{timeoutMs?:int,maxFetchBytes?:int,userAgent?:string,allowPrivateNetworks?:bool}  $config
     * @param  (callable(string):list<array{address:string,family:int}>)|null  $resolver
     */
    public function __construct(
        array $config = [],
        private readonly ?ClientInterface $http = null,
        private $resolver = null,
    ) {
        $this->timeoutMs = $config['timeoutMs'] ?? 30_000;
        $this->maxFetchBytes = $config['maxFetchBytes'] ?? self::FETCH_LIMITS['maxFetchBytes'];
        $this->userAgent = $config['userAgent'] ?? 'molecule-web-content/1.0 (+https://www.molecule.dev)';
        $this->allowPrivateNetworks = ($config['allowPrivateNetworks'] ?? false) === true;
    }

    /**
     * @param  array<string,mixed>  $source
     * @param  array<string,mixed>|null  $options
     * @return array<string,mixed>
     */
    public function fetch(array $source, ?array $options = null): array
    {
        $plan = $this->planRead($source, $options);
        if ($plan['url'] === null) {
            throw new InvalidArgumentException('Pass exactly one of "url" or "html".');
        }

        $fetched = $this->fetchBounded($plan['url']);
        $extracted = self::extractReadable($fetched['body'], [
            'baseUrl' => $fetched['finalUrl'] !== '' ? $fetched['finalUrl'] : $plan['url'],
            'format' => $plan['format'],
            'includeLinks' => $plan['includeLinks'],
        ]);

        $result = [
            'url' => $plan['url'],
            'finalUrl' => $fetched['finalUrl'],
            'statusCode' => $fetched['statusCode'],
        ];
        if ($fetched['contentType'] !== null && $fetched['contentType'] !== '') {
            $result['contentType'] = $fetched['contentType'];
        }
        if (isset($extracted['title'])) {
            $result['title'] = $extracted['title'];
        }
        if (isset($extracted['description'])) {
            $result['description'] = $extracted['description'];
        }
        $result['content'] = $extracted['content'];
        $result['format'] = $extracted['format'];
        if (isset($extracted['links'])) {
            $result['links'] = $extracted['links'];
        }
        $result['truncated'] = $extracted['truncated'];
        $result['bytes'] = strlen($fetched['body']);

        return $result;
    }

    /**
     * @param  array<string,mixed>  $source
     * @param  array<string,mixed>|null  $options
     * @return array<string,mixed>
     */
    public function extract(array $source, ?array $options = null): array
    {
        $plan = $this->planRead($source, $options);
        if ($plan['html'] === null) {
            throw new InvalidArgumentException('Pass exactly one of "url" or "html".');
        }

        $extracted = self::extractReadable($plan['html'], [
            'baseUrl' => $plan['baseUrl'],
            'format' => $plan['format'],
            'includeLinks' => $plan['includeLinks'],
        ]);

        $result = [];
        if ($plan['baseUrl'] !== null) {
            $result['url'] = $plan['baseUrl'];
        }
        if (isset($extracted['title'])) {
            $result['title'] = $extracted['title'];
        }
        if (isset($extracted['description'])) {
            $result['description'] = $extracted['description'];
        }
        $result['content'] = $extracted['content'];
        $result['format'] = $extracted['format'];
        if (isset($extracted['links'])) {
            $result['links'] = $extracted['links'];
        }
        $result['truncated'] = $extracted['truncated'];
        $result['bytes'] = strlen($plan['html']);

        return $result;
    }

    /**
     * @param  array{baseUrl?:string|null,format?:string,includeLinks?:bool,maxContentChars?:int}  $options
     * @return array{title?:string,description?:string,content:string,format:'markdown'|'text',links?:list<array{url:string,text:string}>,truncated:bool}
     */
    public static function extractReadable(string $html, array $options = []): array
    {
        $format = ($options['format'] ?? 'markdown') === 'text' ? 'text' : 'markdown';
        $maxContentChars = $options['maxContentChars'] ?? self::WEB_CONTENT_LIMITS['maxContentChars'];
        $baseUrl = isset($options['baseUrl']) && $options['baseUrl'] !== '' ? $options['baseUrl'] : null;

        $dom = new DOMDocument('1.0', 'UTF-8');
        $prev = libxml_use_internal_errors(true);
        libxml_clear_errors();
        $dom->loadHTML('<?xml encoding="utf-8" ?>'.$html, LIBXML_NONET | LIBXML_NOERROR | LIBXML_NOWARNING);
        libxml_clear_errors();
        libxml_use_internal_errors($prev);

        $xpath = new DOMXPath($dom);

        $description = null;
        $metaNodes = $xpath->query('//meta[(@name="description" or @property="og:description") and @content]');
        if ($metaNodes !== false && $metaNodes->length > 0) {
            $firstMeta = $metaNodes->item(0);
            if ($firstMeta instanceof DOMElement) {
                $descVal = trim($firstMeta->getAttribute('content'));
                if ($descVal !== '') {
                    $description = $descVal;
                }
            }
        }

        $links = ($options['includeLinks'] ?? false) === true ? self::collectLinks($xpath, $baseUrl) : null;

        $title = null;
        $titleNodes = $xpath->query('//title');
        if ($titleNodes !== false && $titleNodes->length > 0) {
            $firstTitle = $titleNodes->item(0);
            $titleText = $firstTitle instanceof DOMNode ? trim($firstTitle->textContent) : '';
            if ($titleText !== '') {
                $title = $titleText;
            }
        }

        $fallbackBodyText = '';
        $bodyNodes = $xpath->query('//body');
        $bodyEl = ($bodyNodes !== false && $bodyNodes->length > 0 && $bodyNodes->item(0) instanceof DOMElement)
            ? $bodyNodes->item(0)
            : null;
        if ($bodyEl !== null) {
            $fallbackBodyText = self::squeeze($bodyEl->textContent);
        }

        // Work on a cloned DOM to strip scripts/chrome without mutating original body fallback.
        $cleanDom = clone $dom;
        $cleanXpath = new DOMXPath($cleanDom);
        self::stripNonContent($cleanXpath);

        $article = self::findArticleContainer($cleanXpath);
        if ($title === null && $article !== null) {
            $h1s = $cleanXpath->query('.//h1', $article);
            if ($h1s !== false && $h1s->length > 0) {
                $firstH1 = $h1s->item(0);
                $h1Text = $firstH1 instanceof DOMNode ? trim($firstH1->textContent) : '';
                if ($h1Text !== '') {
                    $title = $h1Text;
                }
            }
        }

        $articleText = $article !== null ? self::squeeze($article->textContent) : '';
        if ($article !== null && $articleText !== '') {
            $content = $format === 'markdown'
                ? self::nodeToMarkdown($article, $baseUrl)
                : $articleText;
        } else {
            $content = $fallbackBodyText;
        }

        $truncated = mb_strlen($content, 'UTF-8') > $maxContentChars;
        if ($truncated) {
            $content = mb_substr($content, 0, $maxContentChars, 'UTF-8');
        }

        $out = [
            'content' => $content,
            'format' => $format,
            'truncated' => $truncated,
        ];
        if ($title !== null) {
            $out['title'] = $title;
        }
        if ($description !== null) {
            $out['description'] = $description;
        }
        if ($links !== null) {
            $out['links'] = $links;
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $source
     * @param  array<string,mixed>|null  $options
     * @return array{url:?string,html:?string,baseUrl:?string,format:'markdown'|'text',includeLinks:bool}
     */
    private function planRead(array $source, ?array $options): array
    {
        $hasUrl = isset($source['url']) && is_string($source['url']);
        $hasHtml = isset($source['html']) && is_string($source['html']);
        if ($hasUrl === $hasHtml) {
            throw new InvalidArgumentException('Pass exactly one of "url" or "html".');
        }

        $url = $hasUrl ? trim((string) $source['url']) : null;
        $html = $hasHtml ? (string) $source['html'] : null;

        if ($url !== null) {
            if ($url === '' || strlen($url) > self::FETCH_LIMITS['maxUrlChars']) {
                throw new InvalidArgumentException('"url" must be 1-'.self::FETCH_LIMITS['maxUrlChars'].' characters.');
            }
            if (! self::isHttpUrl($url)) {
                throw new InvalidArgumentException('"url" must be an absolute http(s) URL.');
            }
        }

        if ($html !== null) {
            if ($html === '') {
                throw new InvalidArgumentException('"html" must be non-empty text.');
            }
            $htmlLen = mb_strlen($html, 'UTF-8');
            if ($htmlLen > self::WEB_CONTENT_LIMITS['maxHtmlChars']) {
                throw new InvalidArgumentException(
                    '"html" is '.$htmlLen.' characters; the limit is '.self::WEB_CONTENT_LIMITS['maxHtmlChars'].'.'
                );
            }
        }

        $baseUrl = (isset($source['baseUrl']) && is_string($source['baseUrl']) && $source['baseUrl'] !== '')
            ? $source['baseUrl']
            : null;
        if ($baseUrl !== null && ! self::isHttpUrl($baseUrl)) {
            throw new InvalidArgumentException('"baseUrl" must be an absolute http(s) URL.');
        }

        if ($options !== null && array_key_exists('mode', $options) && $options['mode'] !== null && $options['mode'] !== 'raw') {
            throw new InvalidArgumentException(
                'mode "browser" needs a browser engine; this provider never executes page JavaScript. Use a Chromium-backed provider (the hosted molecule.dev one) for script-rendered pages.'
            );
        }

        $formatOption = $options['format'] ?? null;
        if ($formatOption !== null && $formatOption !== 'markdown' && $formatOption !== 'text') {
            throw new InvalidArgumentException('"options.format" must be "markdown" or "text".');
        }
        $format = $formatOption === 'text' ? 'text' : 'markdown';

        if ($options !== null && array_key_exists('includeLinks', $options) && $options['includeLinks'] !== null && ! is_bool($options['includeLinks'])) {
            throw new InvalidArgumentException('"options.includeLinks" must be a boolean.');
        }

        if ($options !== null && array_key_exists('settleMs', $options) && $options['settleMs'] !== null) {
            $settle = $options['settleMs'];
            if (! is_int($settle) || $settle < 0 || $settle > 5000) {
                throw new InvalidArgumentException('"options.settleMs" must be an integer from 0 to 5000.');
            }
            if ($settle > 0) {
                throw new InvalidArgumentException(
                    '"options.settleMs" waits for client-side rendering, which this provider never runs.'
                );
            }
        }

        return [
            'url' => $url,
            'html' => $html,
            'baseUrl' => $baseUrl,
            'format' => $format,
            'includeLinks' => ($options['includeLinks'] ?? false) === true,
        ];
    }

    /** @return array{body:string,statusCode:int,contentType:?string,finalUrl:string} */
    private function fetchBounded(string $start): array
    {
        $client = $this->http ?? new Client;
        $url = $start;

        for ($hop = 0; ; $hop++) {
            if (! $this->allowPrivateNetworks) {
                $this->assertPublicTarget($url);
            }

            $response = $client->request('GET', $url, [
                'allow_redirects' => false,
                'http_errors' => false,
                'timeout' => $this->timeoutMs / 1000,
                'headers' => [
                    'user-agent' => $this->userAgent,
                    'accept' => 'text/html,application/xhtml+xml,text/*;q=0.9,*/*;q=0.1',
                ],
            ]);

            $status = $response->getStatusCode();
            $redirecting = $status >= 300 && $status < 400;
            $location = $redirecting && $response->hasHeader('Location') ? $response->getHeaderLine('Location') : null;

            if ($location === null || $location === '') {
                $body = $this->readBoundedBody($response->getBody());
                $contentType = $response->hasHeader('Content-Type') ? $response->getHeaderLine('Content-Type') : null;

                return [
                    'body' => $body,
                    'statusCode' => $status,
                    'contentType' => $contentType,
                    'finalUrl' => $url,
                ];
            }

            if ($hop >= self::FETCH_LIMITS['maxRedirects']) {
                throw new RuntimeException('The page redirects more than '.self::FETCH_LIMITS['maxRedirects'].' times.');
            }

            $next = self::resolveUrl($location, $url);
            if ($next === null || ! self::isHttpUrl($next)) {
                throw new InvalidArgumentException('"url" must be an absolute http(s) URL.');
            }
            $url = $next;
        }
    }

    private function readBoundedBody(StreamInterface $stream): string
    {
        $chunks = [];
        $size = 0;
        while (! $stream->eof()) {
            $chunk = $stream->read(8192);
            if ($chunk === '') {
                break;
            }
            $size += strlen($chunk);
            if ($size > $this->maxFetchBytes) {
                $mb = number_format($this->maxFetchBytes / (1024 * 1024), 0, '.', '');
                throw new RuntimeException("The page is over {$mb} MB — refused rather than read into memory.");
            }
            $chunks[] = $chunk;
        }

        return implode('', $chunks);
    }

    private function assertPublicTarget(string $url): void
    {
        $host = parse_url($url, PHP_URL_HOST);
        if (! is_string($host) || $host === '') {
            throw new RuntimeException(self::PRIVATE_TARGET);
        }
        $bare = trim($host, '[]');
        $lower = strtolower($bare);

        if ($lower === 'localhost' || str_ends_with($lower, '.localhost')) {
            throw new RuntimeException(self::PRIVATE_TARGET);
        }

        if (filter_var($bare, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) !== false) {
            if (! PublicIp::isPublicIpv4($bare)) {
                throw new RuntimeException(self::PRIVATE_TARGET);
            }

            return;
        }
        if (filter_var($bare, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6) !== false) {
            if (! PublicIp::isPublicIpv6($bare)) {
                throw new RuntimeException(self::PRIVATE_TARGET);
            }

            return;
        }

        if ($this->resolver !== null) {
            $addrs = ($this->resolver)($bare);
            if ($addrs === [] || ! PublicIp::isDialable($addrs)) {
                throw new RuntimeException(self::PRIVATE_TARGET);
            }

            return;
        }

        if ($this->http === null && PublicIp::resolvePublicAddress($bare) === null) {
            throw new RuntimeException(self::PRIVATE_TARGET);
        }
    }

    /** @return list<array{url:string,text:string}> */
    private static function collectLinks(DOMXPath $xpath, ?string $baseUrl): array
    {
        $seen = [];
        $links = [];
        $anchors = $xpath->query('//a[@href]');
        if ($anchors === false) {
            return [];
        }

        foreach ($anchors as $anchor) {
            if (count($links) >= self::WEB_CONTENT_LIMITS['maxLinks']) {
                break;
            }
            if (! $anchor instanceof DOMElement) {
                continue;
            }
            $raw = $anchor->getAttribute('href');
            if ($raw === '') {
                continue;
            }
            $resolved = self::resolveUrl($raw, $baseUrl);
            if ($resolved === null || isset($seen[$resolved])) {
                continue;
            }
            $seen[$resolved] = true;
            $text = mb_substr(self::squeeze($anchor->textContent), 0, self::WEB_CONTENT_LIMITS['maxLinkTextChars'], 'UTF-8');
            $links[] = ['url' => $resolved, 'text' => $text];
        }

        return $links;
    }

    private static function stripNonContent(DOMXPath $xpath): void
    {
        $queries = [
            '//script',
            '//style',
            '//noscript',
            '//template',
            '//svg',
            '//iframe',
            '//nav',
            '//header',
            '//footer',
            '//aside',
            '//form',
            '//*[@role="navigation" or @role="banner" or @role="contentinfo" or @role="complementary"]',
            '//*[@hidden or @aria-hidden="true"]',
        ];
        foreach ($queries as $q) {
            $nodes = $xpath->query($q);
            if ($nodes === false) {
                continue;
            }
            $toRemove = [];
            foreach ($nodes as $node) {
                if ($node instanceof DOMNode) {
                    $toRemove[] = $node;
                }
            }
            foreach ($toRemove as $node) {
                $node->parentNode?->removeChild($node);
            }
        }
    }

    private static function findArticleContainer(DOMXPath $xpath): ?DOMElement
    {
        foreach (['//article', '//main', '//*[@role="main"]'] as $query) {
            $nodes = $xpath->query($query);
            if ($nodes === false || $nodes->length === 0) {
                continue;
            }
            $best = null;
            $bestLen = 0;
            foreach ($nodes as $node) {
                if (! $node instanceof DOMElement) {
                    continue;
                }
                $len = mb_strlen(self::squeeze($node->textContent), 'UTF-8');
                if ($len > $bestLen) {
                    $bestLen = $len;
                    $best = $node;
                }
            }
            if ($best !== null) {
                return $best;
            }
        }

        $body = $xpath->query('//body');
        if ($body !== false && $body->length > 0 && $body->item(0) instanceof DOMElement) {
            return $body->item(0);
        }

        return null;
    }

    private static function nodeToMarkdown(DOMNode $node, ?string $baseUrl): string
    {
        $raw = self::renderMdNode($node, $baseUrl);
        $raw = preg_replace("/\n{3,}/", "\n\n", $raw) ?? $raw;

        return trim($raw);
    }

    private static function renderMdNode(DOMNode $node, ?string $baseUrl): string
    {
        if ($node instanceof DOMText) {
            $text = preg_replace('/[ \t\r\n\f]+/', ' ', $node->wholeText) ?? $node->wholeText;

            return $text;
        }
        if (! $node instanceof DOMElement) {
            return '';
        }

        $tag = strtolower($node->tagName);

        if (preg_match('/^h([1-6])$/', $tag, $m) === 1) {
            $level = (int) $m[1];
            $content = trim(self::renderMdChildren($node, $baseUrl));

            return $content === '' ? '' : "\n\n".str_repeat('#', $level).' '.$content."\n\n";
        }

        if ($tag === 'p') {
            $content = trim(self::renderMdChildren($node, $baseUrl));

            return $content === '' ? '' : "\n\n".$content."\n\n";
        }

        if ($tag === 'br') {
            return "  \n";
        }

        if ($tag === 'hr') {
            return "\n\n---\n\n";
        }

        if ($tag === 'strong' || $tag === 'b') {
            $content = trim(self::renderMdChildren($node, $baseUrl));

            return $content === '' ? '' : '**'.$content.'**';
        }

        if ($tag === 'em' || $tag === 'i') {
            $content = trim(self::renderMdChildren($node, $baseUrl));

            return $content === '' ? '' : '*'.$content.'*';
        }

        if ($tag === 'pre') {
            $lang = '';
            $codeText = $node->textContent;
            for ($child = $node->firstChild; $child !== null; $child = $child->nextSibling) {
                if ($child instanceof DOMElement && strtolower($child->tagName) === 'code') {
                    $codeText = $child->textContent;
                    if (preg_match('/language-([a-zA-Z0-9_-]+)/', $child->getAttribute('class'), $cm) === 1) {
                        $lang = $cm[1];
                    }
                    break;
                }
            }

            return "\n\n```".$lang."\n".trim($codeText, "\r\n")."\n```\n\n";
        }

        if ($tag === 'code') {
            $codeText = trim($node->textContent);

            return $codeText === '' ? '' : '`'.$codeText.'`';
        }

        if ($tag === 'a') {
            $label = trim(self::renderMdChildren($node, $baseUrl));
            $href = $node->getAttribute('href');
            $resolved = $href !== '' ? (self::resolveUrl($href, $baseUrl) ?? $href) : '';
            if ($label === '') {
                return '';
            }

            return $resolved !== '' ? '['.$label.']('.$resolved.')' : $label;
        }

        if ($tag === 'ul' || $tag === 'ol') {
            $lines = [];
            $idx = 1;
            for ($child = $node->firstChild; $child !== null; $child = $child->nextSibling) {
                if (! $child instanceof DOMElement || strtolower($child->tagName) !== 'li') {
                    continue;
                }
                $itemText = trim(self::renderMdChildren($child, $baseUrl));
                if ($itemText === '') {
                    continue;
                }
                $prefix = $tag === 'ol' ? ($idx++).'. ' : '- ';
                $lines[] = $prefix.$itemText;
            }

            return $lines === [] ? '' : "\n\n".implode("\n", $lines)."\n\n";
        }

        if ($tag === 'blockquote') {
            $inner = trim(self::renderMdChildren($node, $baseUrl));
            if ($inner === '') {
                return '';
            }
            $quoted = implode("\n", array_map(static fn (string $line): string => '> '.$line, explode("\n", $inner)));

            return "\n\n".$quoted."\n\n";
        }

        if ($tag === 'table') {
            return self::renderMdTable($node, $baseUrl);
        }

        $inner = self::renderMdChildren($node, $baseUrl);
        if (in_array($tag, ['div', 'section', 'article', 'main'], true)) {
            $trimmed = trim($inner);

            return $trimmed === '' ? '' : "\n\n".$trimmed."\n\n";
        }

        return $inner;
    }

    private static function renderMdChildren(DOMNode $parent, ?string $baseUrl): string
    {
        $parts = [];
        for ($child = $parent->firstChild; $child !== null; $child = $child->nextSibling) {
            $parts[] = self::renderMdNode($child, $baseUrl);
        }

        return implode('', $parts);
    }

    private static function renderMdTable(DOMElement $table, ?string $baseUrl): string
    {
        $doc = $table->ownerDocument;
        if (! $doc instanceof DOMDocument) {
            return '';
        }
        $xpath = new DOMXPath($doc);
        $trNodes = $xpath->query('.//tr', $table);
        if ($trNodes === false || $trNodes->length === 0) {
            return '';
        }

        /** @var list<list<string>> $rows */
        $rows = [];
        foreach ($trNodes as $tr) {
            if (! $tr instanceof DOMElement) {
                continue;
            }
            $cells = [];
            for ($cell = $tr->firstChild; $cell !== null; $cell = $cell->nextSibling) {
                if (! $cell instanceof DOMElement) {
                    continue;
                }
                $cellTag = strtolower($cell->tagName);
                if ($cellTag !== 'th' && $cellTag !== 'td') {
                    continue;
                }
                $text = str_replace('|', '\\|', self::squeeze(self::renderMdChildren($cell, $baseUrl)));
                $cells[] = $text;
            }
            if ($cells !== []) {
                $rows[] = $cells;
            }
        }
        if ($rows === []) {
            return '';
        }

        $colCount = max(array_map('count', $rows));
        $lines = [];
        foreach ($rows as $i => $row) {
            while (count($row) < $colCount) {
                $row[] = '';
            }
            $lines[] = '| '.implode(' | ', $row).' |';
            if ($i === 0) {
                $lines[] = '| '.implode(' | ', array_fill(0, $colCount, '---')).' |';
            }
        }

        return "\n\n".implode("\n", $lines)."\n\n";
    }

    private static function squeeze(string $text): string
    {
        return trim(preg_replace('/[ \t\r\n\f]+/', ' ', $text) ?? $text);
    }

    private static function isHttpUrl(string $url): bool
    {
        $parts = parse_url($url);
        if (! is_array($parts)) {
            return false;
        }
        $scheme = strtolower((string) ($parts['scheme'] ?? ''));
        $host = (string) ($parts['host'] ?? '');

        return ($scheme === 'http' || $scheme === 'https') && $host !== '';
    }

    private static function resolveUrl(string $raw, ?string $baseUrl): ?string
    {
        $trimmed = trim($raw);
        if ($trimmed === '') {
            return null;
        }

        // Reject explicit non-http(s) schemes (mailto:, javascript:, tel:, data:, ftp:, etc.)
        if (preg_match('/^([a-zA-Z][a-zA-Z0-9+.-]*):/', $trimmed, $m) === 1) {
            $scheme = strtolower($m[1]);
            if ($scheme !== 'http' && $scheme !== 'https') {
                return null;
            }
            $parsed = parse_url($trimmed);
            if (! is_array($parsed) || ! isset($parsed['host']) || $parsed['host'] === '') {
                return null;
            }

            return self::formatNormalizedUrl($parsed);
        }

        if ($baseUrl === null || ! self::isHttpUrl($baseUrl)) {
            return null;
        }

        $base = parse_url($baseUrl);
        if (! is_array($base) || ! isset($base['scheme'], $base['host'])) {
            return null;
        }

        if (str_starts_with($trimmed, '//')) {
            $candidate = strtolower($base['scheme']).':'.$trimmed;
            $parsed = parse_url($candidate);

            return is_array($parsed) && isset($parsed['host']) ? self::formatNormalizedUrl($parsed) : null;
        }

        $target = [
            'scheme' => strtolower($base['scheme']),
            'host' => strtolower($base['host']),
        ];
        if (isset($base['port'])) {
            $target['port'] = $base['port'];
        }

        if (str_starts_with($trimmed, '#')) {
            $target['path'] = $base['path'] ?? '/';
            if (isset($base['query'])) {
                $target['query'] = $base['query'];
            }
            $target['fragment'] = substr($trimmed, 1);

            return self::formatNormalizedUrl($target);
        }

        if (str_starts_with($trimmed, '?')) {
            $target['path'] = $base['path'] ?? '/';
            $qParts = explode('#', substr($trimmed, 1), 2);
            $target['query'] = $qParts[0];
            if (isset($qParts[1])) {
                $target['fragment'] = $qParts[1];
            }

            return self::formatNormalizedUrl($target);
        }

        $fragParts = explode('#', $trimmed, 2);
        $queryParts = explode('?', $fragParts[0], 2);
        $relPath = $queryParts[0];

        if (str_starts_with($relPath, '/')) {
            $mergedPath = $relPath;
        } else {
            $basePath = $base['path'] ?? '/';
            $dir = str_contains($basePath, '/') ? substr($basePath, 0, (int) strrpos($basePath, '/') + 1) : '/';
            $mergedPath = $dir.$relPath;
        }

        $target['path'] = self::removeDotSegments($mergedPath);
        if (isset($queryParts[1])) {
            $target['query'] = $queryParts[1];
        }
        if (isset($fragParts[1])) {
            $target['fragment'] = $fragParts[1];
        }

        return self::formatNormalizedUrl($target);
    }

    /** @param array<string,mixed> $parts */
    private static function formatNormalizedUrl(array $parts): string
    {
        $scheme = strtolower((string) ($parts['scheme'] ?? 'https'));
        $host = strtolower((string) ($parts['host'] ?? ''));
        $port = isset($parts['port']) && is_int($parts['port']) ? $parts['port'] : null;
        $defaultPort = $scheme === 'https' ? 443 : 80;
        $portStr = ($port !== null && $port !== $defaultPort) ? ':'.$port : '';
        $path = isset($parts['path']) && is_string($parts['path']) && $parts['path'] !== ''
            ? self::removeDotSegments($parts['path'])
            : '/';
        $query = isset($parts['query']) && is_string($parts['query']) ? '?'.$parts['query'] : '';
        $fragment = isset($parts['fragment']) && is_string($parts['fragment']) ? '#'.$parts['fragment'] : '';

        return $scheme.'://'.$host.$portStr.$path.$query.$fragment;
    }

    private static function removeDotSegments(string $path): string
    {
        $segments = explode('/', $path);
        $output = [];
        $trailingSlash = str_ends_with($path, '/') || str_ends_with($path, '/.') || str_ends_with($path, '/..');
        foreach ($segments as $segment) {
            if ($segment === '' || $segment === '.') {
                continue;
            }
            if ($segment === '..') {
                array_pop($output);
            } else {
                $output[] = $segment;
            }
        }

        $result = '/'.implode('/', $output);
        if ($trailingSlash && $result !== '/') {
            $result .= '/';
        }

        return $result;
    }
}
