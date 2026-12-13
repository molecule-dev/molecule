<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Closure;
use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use Throwable;

/**
 * Pure-function RSS 2.0, Atom 1.0, and JSON Feed 1.1 serializers plus cached HTTP handler.
 *
 * @phpstan-type FeedAuthor array{name:string,email?:string,url?:string,avatarUrl?:string}
 * @phpstan-type FeedItemEnclosure array{url:string,type?:string,length?:int|float,title?:string,durationSeconds?:int|float}
 * @phpstan-type FeedItemItunes array{
 *   durationSeconds?:int|float,
 *   imageUrl?:string,
 *   author?:string,
 *   explicit?:bool,
 *   episode?:int|float,
 *   season?:int|float,
 *   summary?:string
 * }
 * @phpstan-type FeedChannelItunes array{
 *   author?:string,
 *   owner?:array{name:string,email:string},
 *   imageUrl?:string,
 *   explicit?:bool,
 *   categories?:list<string>,
 *   summary?:string,
 *   type?:string
 * }
 * @phpstan-type FeedItem array{
 *   id:string,
 *   title:string,
 *   link?:string,
 *   summary?:string,
 *   content?:string,
 *   contentIsHtml?:bool,
 *   authors?:list<FeedAuthor>,
 *   publishedAt?:string|DateTimeInterface,
 *   updatedAt?:string|DateTimeInterface,
 *   categories?:list<string>,
 *   enclosures?:list<FeedItemEnclosure>,
 *   itunes?:FeedItemItunes
 * }
 * @phpstan-type Feed array{
 *   title:string,
 *   link:string,
 *   description?:string,
 *   feedUrl?:string,
 *   language?:string,
 *   updatedAt?:string|DateTimeInterface,
 *   authors?:list<FeedAuthor>,
 *   copyright?:string,
 *   imageUrl?:string,
 *   categories?:list<string>,
 *   itunes?:FeedChannelItunes,
 *   items:list<FeedItem>
 * }
 * @phpstan-type FeedRequest array{extension:string,ifNoneMatch?:string}
 * @phpstan-type FeedResponse array{status:int,headers:array<string,string>,body:string}
 */
final class FeedRss
{
    public const array FEED_CONTENT_TYPES = [
        'rss-2.0' => 'application/rss+xml; charset=utf-8',
        'atom-1.0' => 'application/atom+xml; charset=utf-8',
        'json-feed' => 'application/feed+json; charset=utf-8',
    ];

    private const string ATOM_NS = 'http://www.w3.org/2005/Atom';

    private const string CONTENT_NS = 'http://purl.org/rss/1.0/modules/content/';

    private const string ITUNES_NS = 'http://www.itunes.com/dtds/podcast-1.0.dtd';

    private const string JSON_FEED_VERSION = 'https://jsonfeed.org/version/1.1';

    /** @var array<string,string> */
    private const array DEFAULT_EXTENSIONS = [
        'rss' => 'rss-2.0',
        'atom' => 'atom-1.0',
        'json' => 'json-feed',
    ];

    /** @var array<string,bool> */
    private const array ALLOWED_URL_SCHEMES = [
        'http' => true,
        'https' => true,
        'mailto' => true,
        'ftp' => true,
        'tel' => true,
    ];

    public static function escapeXml(string|int|float|bool|null $value): string
    {
        if ($value === null) {
            return '';
        }
        $s = is_bool($value) ? ($value ? 'true' : 'false') : (string) $value;
        $len = strlen($s);
        $out = '';
        for ($i = 0; $i < $len; $i++) {
            $ch = ord($s[$i]);
            if ($ch < 0x20 && $ch !== 0x09 && $ch !== 0x0A && $ch !== 0x0D) {
                continue;
            }
            $c = $s[$i];
            if ($c === '&') {
                $out .= '&amp;';
            } elseif ($c === '<') {
                $out .= '&lt;';
            } elseif ($c === '>') {
                $out .= '&gt;';
            } elseif ($c === '"') {
                $out .= '&quot;';
            } elseif ($c === "'") {
                $out .= '&apos;';
            } else {
                $out .= $c;
            }
        }

        return $out;
    }

    public static function wrapCdata(?string $value): string
    {
        if ($value === null || $value === '') {
            return '<![CDATA[]]>';
        }
        $len = strlen($value);
        $cleaned = '';
        for ($i = 0; $i < $len; $i++) {
            $ch = ord($value[$i]);
            if ($ch < 0x20 && $ch !== 0x09 && $ch !== 0x0A && $ch !== 0x0D) {
                continue;
            }
            $cleaned .= $value[$i];
        }
        $safe = str_replace(']]>', ']]]]><![CDATA[>', $cleaned);

        return '<![CDATA['.$safe.']]>';
    }

    public static function escapeAttr(string|int|float|bool|null $value): string
    {
        return self::escapeXml($value);
    }

    public static function escapeUrl(?string $value): string
    {
        if ($value === null) {
            return '';
        }
        $s = trim($value);
        if ($s === '') {
            return '';
        }
        if (preg_match('/^([a-zA-Z][a-zA-Z0-9+.-]*):/', $s, $m) === 1) {
            $scheme = strtolower($m[1]);
            if (! isset(self::ALLOWED_URL_SCHEMES[$scheme])) {
                return 'about:blank';
            }
        }

        return self::escapeXml($s);
    }

    public static function toIso(DateTimeInterface|string|null $value): ?string
    {
        $date = self::parseDate($value);
        if ($date === null) {
            return null;
        }

        return $date->format('Y-m-d\TH:i:s.v\Z');
    }

    public static function toRfc822(DateTimeInterface|string|null $value): ?string
    {
        $date = self::parseDate($value);
        if ($date === null) {
            return null;
        }

        return $date->format('D, d M Y H:i:s').' GMT';
    }

    public static function toHhMmSs(int|float|null $seconds): ?string
    {
        if ($seconds === null) {
            return null;
        }
        if (! is_finite((float) $seconds) || $seconds < 0) {
            return null;
        }
        $total = (int) floor((float) $seconds);
        $h = intdiv($total, 3600);
        $m = intdiv($total % 3600, 60);
        $s = $total % 60;

        return sprintf('%02d:%02d:%02d', $h, $m, $s);
    }

    public static function assertFeedShape(mixed $feed, string $format): void
    {
        if (! is_array($feed)) {
            throw new FeedSerializeError('feed must be an object', $format);
        }
        if (! isset($feed['title']) || ! is_string($feed['title']) || $feed['title'] === '') {
            throw new FeedSerializeError('feed.title is required', $format);
        }
        if (! isset($feed['link']) || ! is_string($feed['link']) || $feed['link'] === '') {
            throw new FeedSerializeError('feed.link is required', $format);
        }
        if ($format === 'rss-2.0' && (! isset($feed['description']) || ! is_string($feed['description']) || $feed['description'] === '')) {
            throw new FeedSerializeError('feed.description is required for RSS 2.0', $format);
        }
        if (! isset($feed['items']) || ! is_array($feed['items']) || ! array_is_list($feed['items'])) {
            throw new FeedSerializeError('feed.items must be an array', $format);
        }
        foreach ($feed['items'] as $i => $item) {
            if (! is_array($item)) {
                throw new FeedSerializeError("feed.items[{$i}] must be an object", $format);
            }
            if (! isset($item['id']) || ! is_string($item['id']) || $item['id'] === '') {
                throw new FeedSerializeError("feed.items[{$i}].id is required", $format);
            }
            if (! array_key_exists('title', $item) || ! is_string($item['title'])) {
                throw new FeedSerializeError("feed.items[{$i}].title must be a string", $format);
            }
        }
    }

    public static function indent(string $body, int $pad): string
    {
        if ($body === '') {
            return '';
        }
        $prefix = str_repeat(' ', $pad);
        $lines = explode("\n", $body);
        $out = [];
        foreach ($lines as $line) {
            $out[] = $line === '' ? $line : $prefix.$line;
        }

        return implode("\n", $out);
    }

    public static function looksLikeHttpUrl(?string $value): bool
    {
        if ($value === null || $value === '') {
            return false;
        }

        return preg_match('/^https?:\/\//i', trim($value)) === 1;
    }

    /**
     * @param  array<string,mixed>  $feed
     * @param  array{xmlDeclaration?:string,pretty?:bool}  $options
     */
    public static function serializeRss2(array $feed, array $options = []): string
    {
        self::assertFeedShape($feed, 'rss-2.0');
        /** @var Feed $feed */
        $pretty = ($options['pretty'] ?? true) !== false;
        $xmlDecl = $options['xmlDeclaration'] ?? '<?xml version="1.0" encoding="UTF-8"?>';
        $podcastMode = isset($feed['itunes']);

        $nsAttrs = [
            'version="2.0"',
            'xmlns:dc="http://purl.org/dc/elements/1.1/"',
            'xmlns:content="'.self::CONTENT_NS.'"',
            'xmlns:atom="'.self::ATOM_NS.'"',
        ];
        if ($podcastMode) {
            $nsAttrs[] = 'xmlns:itunes="'.self::ITUNES_NS.'"';
        }

        $channel = [];
        $channel[] = '<title>'.self::escapeXml($feed['title']).'</title>';
        $channel[] = '<link>'.self::escapeUrl($feed['link']).'</link>';
        $channel[] = '<description>'.self::escapeXml($feed['description'] ?? '').'</description>';

        if (isset($feed['language']) && $feed['language'] !== '') {
            $channel[] = '<language>'.self::escapeXml($feed['language']).'</language>';
        }
        if (isset($feed['copyright']) && $feed['copyright'] !== '') {
            $channel[] = '<copyright>'.self::escapeXml($feed['copyright']).'</copyright>';
        }
        if (isset($feed['authors']) && $feed['authors'] !== []) {
            $a = $feed['authors'][0];
            $hasEmail = isset($a['email']) && $a['email'] !== '';
            $hasName = $a['name'] !== '';
            if ($hasEmail && $hasName) {
                $channel[] = '<managingEditor>'.self::escapeXml($a['email'].' ('.$a['name'].')').'</managingEditor>';
            } elseif ($hasEmail) {
                $channel[] = '<managingEditor>'.self::escapeXml($a['email']).'</managingEditor>';
            }
        }

        $lastBuild = self::toRfc822($feed['updatedAt'] ?? null);
        if ($lastBuild !== null) {
            $channel[] = '<lastBuildDate>'.self::escapeXml($lastBuild).'</lastBuildDate>';
        }

        if (isset($feed['feedUrl']) && $feed['feedUrl'] !== '') {
            $channel[] = '<atom:link href="'.self::escapeAttr($feed['feedUrl']).'" rel="self" type="application/rss+xml"/>';
        }

        if (isset($feed['imageUrl']) && $feed['imageUrl'] !== '') {
            if ($pretty) {
                $channel[] = '<image>'."\n"
                    .'  <url>'.self::escapeUrl($feed['imageUrl']).'</url>'."\n"
                    .'  <title>'.self::escapeXml($feed['title']).'</title>'."\n"
                    .'  <link>'.self::escapeUrl($feed['link']).'</link>'."\n"
                    .'</image>';
            } else {
                $channel[] = '<image>'
                    .'<url>'.self::escapeUrl($feed['imageUrl']).'</url>'
                    .'<title>'.self::escapeXml($feed['title']).'</title>'
                    .'<link>'.self::escapeUrl($feed['link']).'</link>'
                    .'</image>';
            }
        }

        if (isset($feed['categories'])) {
            foreach ($feed['categories'] as $cat) {
                $channel[] = '<category>'.self::escapeXml($cat).'</category>';
            }
        }

        if (isset($feed['itunes'])) {
            $it = $feed['itunes'];
            if (isset($it['author']) && $it['author'] !== '') {
                $channel[] = '<itunes:author>'.self::escapeXml($it['author']).'</itunes:author>';
            }
            if (isset($it['summary']) && $it['summary'] !== '') {
                $channel[] = '<itunes:summary>'.self::wrapCdata($it['summary']).'</itunes:summary>';
            }
            if (array_key_exists('explicit', $it)) {
                $channel[] = '<itunes:explicit>'.($it['explicit'] ? 'true' : 'false').'</itunes:explicit>';
            }
            if (isset($it['imageUrl']) && $it['imageUrl'] !== '') {
                $channel[] = '<itunes:image href="'.self::escapeAttr($it['imageUrl']).'"/>';
            }
            if (isset($it['type']) && $it['type'] !== '') {
                $channel[] = '<itunes:type>'.self::escapeXml($it['type']).'</itunes:type>';
            }
            if (isset($it['owner'])) {
                if ($pretty) {
                    $channel[] = '<itunes:owner>'."\n"
                        .'  <itunes:name>'.self::escapeXml($it['owner']['name']).'</itunes:name>'."\n"
                        .'  <itunes:email>'.self::escapeXml($it['owner']['email']).'</itunes:email>'."\n"
                        .'</itunes:owner>';
                } else {
                    $channel[] = '<itunes:owner>'
                        .'<itunes:name>'.self::escapeXml($it['owner']['name']).'</itunes:name>'
                        .'<itunes:email>'.self::escapeXml($it['owner']['email']).'</itunes:email>'
                        .'</itunes:owner>';
                }
            }
            if (isset($it['categories'])) {
                foreach ($it['categories'] as $cat) {
                    $channel[] = '<itunes:category text="'.self::escapeAttr($cat).'"/>';
                }
            }
        }

        foreach ($feed['items'] as $item) {
            $channel[] = self::renderRssItem($item, $podcastMode, $pretty);
        }

        if (! $pretty) {
            return $xmlDecl.'<rss '.implode(' ', $nsAttrs).'><channel>'.implode('', $channel).'</channel></rss>';
        }

        $channelBody = implode("\n", $channel);

        return $xmlDecl."\n<rss ".implode(' ', $nsAttrs).">\n  <channel>\n".self::indent($channelBody, 4)."\n  </channel>\n</rss>";
    }

    /**
     * @param  array<string,mixed>  $feed
     * @param  array{xmlDeclaration?:string,pretty?:bool}  $options
     */
    public static function serializeAtom1(array $feed, array $options = []): string
    {
        self::assertFeedShape($feed, 'atom-1.0');
        /** @var Feed $feed */
        $pretty = ($options['pretty'] ?? true) !== false;
        $xmlDecl = $options['xmlDeclaration'] ?? '<?xml version="1.0" encoding="UTF-8"?>';
        $feedUpdated = self::toIso($feed['updatedAt'] ?? null)
            ?? (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');

        $root = [];
        $feedId = $feed['feedUrl'] ?? $feed['link'];
        $root[] = '<id>'.self::escapeXml($feedId).'</id>';
        $root[] = '<title>'.self::escapeXml($feed['title']).'</title>';
        if (isset($feed['description']) && $feed['description'] !== '') {
            $root[] = '<subtitle>'.self::escapeXml($feed['description']).'</subtitle>';
        }
        $root[] = '<updated>'.self::escapeXml($feedUpdated).'</updated>';
        $root[] = '<link rel="alternate" href="'.self::escapeAttr($feed['link']).'"/>';
        if (isset($feed['feedUrl']) && $feed['feedUrl'] !== '') {
            $root[] = '<link rel="self" href="'.self::escapeAttr($feed['feedUrl']).'" type="application/atom+xml"/>';
        }
        if (isset($feed['imageUrl']) && $feed['imageUrl'] !== '') {
            $root[] = '<logo>'.self::escapeUrl($feed['imageUrl']).'</logo>';
            $root[] = '<icon>'.self::escapeUrl($feed['imageUrl']).'</icon>';
        }
        if (isset($feed['copyright']) && $feed['copyright'] !== '') {
            $root[] = '<rights>'.self::escapeXml($feed['copyright']).'</rights>';
        }
        if (isset($feed['authors'])) {
            foreach ($feed['authors'] as $author) {
                $root[] = self::renderAtomAuthor($author, $pretty);
            }
        }
        foreach ($feed['items'] as $item) {
            $root[] = self::renderAtomEntry($item, $feedUpdated, $pretty);
        }

        $langAttr = isset($feed['language']) && $feed['language'] !== ''
            ? ' xml:lang="'.self::escapeAttr($feed['language']).'"'
            : '';
        if (! $pretty) {
            return $xmlDecl.'<feed xmlns="'.self::ATOM_NS.'"'.$langAttr.'>'.implode('', $root).'</feed>';
        }

        return $xmlDecl."\n<feed xmlns=\"".self::ATOM_NS.'"'.$langAttr.">\n".self::indent(implode("\n", $root), 2)."\n</feed>";
    }

    /**
     * @param  array<string,mixed>  $feed
     * @param  array{pretty?:bool}  $options
     */
    public static function serializeJsonFeed(array $feed, array $options = []): string
    {
        self::assertFeedShape($feed, 'json-feed');
        /** @var Feed $feed */
        $out = [
            'version' => self::JSON_FEED_VERSION,
            'title' => $feed['title'],
            'home_page_url' => $feed['link'],
        ];

        if (isset($feed['feedUrl']) && $feed['feedUrl'] !== '') {
            $out['feed_url'] = $feed['feedUrl'];
        }
        if (isset($feed['description']) && $feed['description'] !== '') {
            $out['description'] = $feed['description'];
        }
        if (isset($feed['language']) && $feed['language'] !== '') {
            $out['language'] = $feed['language'];
        }
        if (isset($feed['imageUrl']) && $feed['imageUrl'] !== '') {
            $out['icon'] = $feed['imageUrl'];
            $out['favicon'] = $feed['imageUrl'];
        }
        if (isset($feed['authors']) && $feed['authors'] !== []) {
            $out['authors'] = array_map(self::jsonAuthor(...), $feed['authors']);
        }

        $items = [];
        foreach ($feed['items'] as $item) {
            $obj = [
                'id' => $item['id'],
                'title' => $item['title'],
            ];
            if (isset($item['link']) && $item['link'] !== '') {
                $obj['url'] = $item['link'];
                $obj['external_url'] = $item['link'];
            }
            if (array_key_exists('summary', $item)) {
                $obj['summary'] = $item['summary'];
            }
            if (array_key_exists('content', $item)) {
                $isHtml = ($item['contentIsHtml'] ?? true) !== false;
                if ($isHtml) {
                    $obj['content_html'] = $item['content'];
                } else {
                    $obj['content_text'] = $item['content'];
                }
            }
            $datePublished = self::toIso($item['publishedAt'] ?? null);
            if ($datePublished !== null) {
                $obj['date_published'] = $datePublished;
            }
            $dateModified = self::toIso($item['updatedAt'] ?? null);
            if ($dateModified !== null) {
                $obj['date_modified'] = $dateModified;
            }
            if (isset($item['authors']) && $item['authors'] !== []) {
                $obj['authors'] = array_map(self::jsonAuthor(...), $item['authors']);
            }
            if (isset($item['categories']) && $item['categories'] !== []) {
                $obj['tags'] = $item['categories'];
            }
            if (isset($item['enclosures']) && $item['enclosures'] !== []) {
                $attachments = [];
                foreach ($item['enclosures'] as $enc) {
                    $att = [
                        'url' => $enc['url'],
                        'mime_type' => $enc['type'] ?? 'application/octet-stream',
                    ];
                    if (isset($enc['length']) && is_finite((float) $enc['length'])) {
                        $att['size_in_bytes'] = $enc['length'];
                    }
                    if (isset($enc['durationSeconds']) && is_finite((float) $enc['durationSeconds'])) {
                        $att['duration_in_seconds'] = $enc['durationSeconds'];
                    }
                    if (isset($enc['title']) && $enc['title'] !== '') {
                        $att['title'] = $enc['title'];
                    }
                    $attachments[] = $att;
                }
                $obj['attachments'] = $attachments;
            }
            $items[] = $obj;
        }
        $out['items'] = $items;

        $flags = JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR;
        if (($options['pretty'] ?? false) === true) {
            // PHP JSON_PRETTY_PRINT uses 4 spaces; convert leading 4-space indents to 2 spaces to match JS JSON.stringify(out, null, 2).
            $encoded = json_encode($out, $flags | JSON_PRETTY_PRINT);

            return (string) preg_replace_callback('/^ +/m', static fn (array $m): string => str_repeat(' ', intdiv(strlen($m[0]), 2)), $encoded);
        }

        return json_encode($out, $flags);
    }

    /** @param array<string,mixed> $feed */
    public static function serializeFeed(array $feed, string $format): string
    {
        if ($format === 'rss-2.0') {
            return self::serializeRss2($feed);
        }
        if ($format === 'atom-1.0') {
            return self::serializeAtom1($feed);
        }

        return self::serializeJsonFeed($feed);
    }

    /**
     * @param  array{
     *   loadFeed:callable():array<string,mixed>,
     *   cacheTtlMs?:int,
     *   extensions?:array<string,string>,
     *   onError?:callable(Throwable):void,
     *   now?:callable():int
     * }  $options
     * @return Closure(FeedRequest): FeedResponse
     */
    public static function createFeedHandler(array $options): Closure
    {
        $ttl = $options['cacheTtlMs'] ?? 60_000;
        $extMap = array_merge(self::DEFAULT_EXTENSIONS, $options['extensions'] ?? []);
        $onError = $options['onError'] ?? static function (Throwable $err): void {};
        $nowFn = $options['now'] ?? static fn (): int => (int) floor(microtime(true) * 1000);
        $loadFeed = $options['loadFeed'];
        /** @var array<string,array{body:string,contentType:string,generatedAt:int,etag:string}> $cache */
        $cache = [];

        return static function (array $req) use ($ttl, $extMap, $onError, $nowFn, $loadFeed, &$cache): array {
            $ext = strtolower($req['extension']);
            $format = $extMap[$ext] ?? null;
            if ($format === null) {
                return ['status' => 404, 'headers' => [], 'body' => ''];
            }

            $now = $nowFn();
            $entry = $cache[$format] ?? null;
            if ($entry === null || ($ttl > 0 && ($now - $entry['generatedAt']) > $ttl) || $ttl === 0) {
                try {
                    $feed = $loadFeed();
                    $body = self::serializeFeed($feed, $format);
                    $entry = [
                        'body' => $body,
                        'contentType' => self::FEED_CONTENT_TYPES[$format] ?? 'application/octet-stream',
                        'generatedAt' => $now,
                        'etag' => '"'.self::djb2Hash($body).'"',
                    ];
                    if ($ttl > 0) {
                        $cache[$format] = $entry;
                    } else {
                        unset($cache[$format]);
                    }
                } catch (Throwable $err) {
                    $onError($err);

                    return ['status' => 503, 'headers' => [], 'body' => ''];
                }
            }

            if (isset($req['ifNoneMatch']) && $req['ifNoneMatch'] !== '' && $req['ifNoneMatch'] === $entry['etag']) {
                return [
                    'status' => 304,
                    'headers' => ['ETag' => $entry['etag']],
                    'body' => '',
                ];
            }

            return [
                'status' => 200,
                'headers' => [
                    'Content-Type' => $entry['contentType'],
                    'ETag' => $entry['etag'],
                    'Cache-Control' => $ttl > 0 ? 'public, max-age='.intdiv($ttl, 1000) : 'no-store',
                ],
                'body' => $entry['body'],
            ];
        };
    }

    /** @param FeedItem $item */
    private static function renderRssItem(array $item, bool $podcastMode, bool $pretty): string
    {
        $lines = [];
        $lines[] = '<title>'.self::escapeXml($item['title']).'</title>';

        if (isset($item['link']) && $item['link'] !== '') {
            $lines[] = '<link>'.self::escapeUrl($item['link']).'</link>';
        }

        $isPermalink = self::looksLikeHttpUrl($item['id']);
        $lines[] = '<guid isPermaLink="'.($isPermalink ? 'true' : 'false').'">'.self::escapeXml($item['id']).'</guid>';

        $pubDate = self::toRfc822($item['publishedAt'] ?? null);
        if ($pubDate !== null) {
            $lines[] = '<pubDate>'.self::escapeXml($pubDate).'</pubDate>';
        }

        if (isset($item['authors']) && $item['authors'] !== []) {
            $author = $item['authors'][0];
            $hasEmail = isset($author['email']) && $author['email'] !== '';
            $hasName = $author['name'] !== '';
            if ($hasEmail && $hasName) {
                $lines[] = '<author>'.self::escapeXml($author['email'].' ('.$author['name'].')').'</author>';
            } elseif ($hasEmail) {
                $lines[] = '<author>'.self::escapeXml($author['email']).'</author>';
            } elseif ($hasName) {
                $lines[] = '<dc:creator>'.self::escapeXml($author['name']).'</dc:creator>';
            }
        }

        if (isset($item['categories'])) {
            foreach ($item['categories'] as $cat) {
                $lines[] = '<category>'.self::escapeXml($cat).'</category>';
            }
        }

        if (array_key_exists('summary', $item)) {
            $lines[] = '<description>'.self::wrapCdata($item['summary']).'</description>';
        }

        if (array_key_exists('content', $item)) {
            $lines[] = '<content:encoded>'.self::wrapCdata($item['content']).'</content:encoded>';
        }

        if (isset($item['enclosures'])) {
            foreach ($item['enclosures'] as $enc) {
                $url = self::escapeAttr($enc['url']);
                $type = self::escapeAttr($enc['type'] ?? 'application/octet-stream');
                $length = isset($enc['length']) && is_finite((float) $enc['length'])
                    ? self::formatJsNumber($enc['length'])
                    : '0';
                $lines[] = '<enclosure url="'.$url.'" length="'.self::escapeAttr($length).'" type="'.$type.'"/>';
            }
        }

        if ($podcastMode && isset($item['itunes'])) {
            $it = $item['itunes'];
            if (isset($it['author']) && $it['author'] !== '') {
                $lines[] = '<itunes:author>'.self::escapeXml($it['author']).'</itunes:author>';
            }
            $dur = self::toHhMmSs($it['durationSeconds'] ?? null);
            if ($dur !== null) {
                $lines[] = '<itunes:duration>'.self::escapeXml($dur).'</itunes:duration>';
            }
            if (array_key_exists('explicit', $it)) {
                $lines[] = '<itunes:explicit>'.($it['explicit'] ? 'true' : 'false').'</itunes:explicit>';
            }
            if (isset($it['imageUrl']) && $it['imageUrl'] !== '') {
                $lines[] = '<itunes:image href="'.self::escapeAttr($it['imageUrl']).'"/>';
            }
            if (isset($it['episode']) && is_finite((float) $it['episode'])) {
                $lines[] = '<itunes:episode>'.self::escapeXml(self::formatJsNumber($it['episode'])).'</itunes:episode>';
            }
            if (isset($it['season']) && is_finite((float) $it['season'])) {
                $lines[] = '<itunes:season>'.self::escapeXml(self::formatJsNumber($it['season'])).'</itunes:season>';
            }
            if (isset($it['summary']) && $it['summary'] !== '') {
                $lines[] = '<itunes:summary>'.self::wrapCdata($it['summary']).'</itunes:summary>';
            }
        }

        $inner = implode($pretty ? "\n" : '', $lines);
        if (! $pretty) {
            return '<item>'.$inner.'</item>';
        }

        return "<item>\n".self::indent($inner, 2)."\n</item>";
    }

    /** @param FeedAuthor $author */
    private static function renderAtomAuthor(array $author, bool $pretty): string
    {
        $name = $author['name'] !== '' ? $author['name'] : 'Anonymous';
        $parts = ['<name>'.self::escapeXml($name).'</name>'];
        if (isset($author['email']) && $author['email'] !== '') {
            $parts[] = '<email>'.self::escapeXml($author['email']).'</email>';
        }
        if (isset($author['url']) && $author['url'] !== '') {
            $parts[] = '<uri>'.self::escapeUrl($author['url']).'</uri>';
        }
        if (! $pretty) {
            return '<author>'.implode('', $parts).'</author>';
        }

        return "<author>\n".self::indent(implode("\n", $parts), 2)."\n</author>";
    }

    /** @param FeedItem $item */
    private static function renderAtomEntry(array $item, string $feedUpdated, bool $pretty): string
    {
        $lines = [];
        $lines[] = '<id>'.self::escapeXml($item['id']).'</id>';
        $lines[] = '<title>'.self::escapeXml($item['title']).'</title>';

        if (isset($item['link']) && $item['link'] !== '') {
            $lines[] = '<link rel="alternate" href="'.self::escapeAttr($item['link']).'"/>';
        }

        $updated = self::toIso($item['updatedAt'] ?? null) ?? self::toIso($item['publishedAt'] ?? null) ?? $feedUpdated;
        $lines[] = '<updated>'.self::escapeXml($updated).'</updated>';

        $published = self::toIso($item['publishedAt'] ?? null);
        if ($published !== null) {
            $lines[] = '<published>'.self::escapeXml($published).'</published>';
        }

        if (isset($item['authors'])) {
            foreach ($item['authors'] as $author) {
                $lines[] = self::renderAtomAuthor($author, $pretty);
            }
        }

        if (isset($item['categories'])) {
            foreach ($item['categories'] as $cat) {
                $lines[] = '<category term="'.self::escapeAttr($cat).'"/>';
            }
        }

        if (array_key_exists('summary', $item)) {
            $lines[] = '<summary type="html">'.self::wrapCdata($item['summary']).'</summary>';
        }

        if (array_key_exists('content', $item)) {
            $isHtml = ($item['contentIsHtml'] ?? true) !== false;
            if ($isHtml) {
                $lines[] = '<content type="html">'.self::wrapCdata($item['content']).'</content>';
            } else {
                $lines[] = '<content type="text">'.self::escapeXml($item['content']).'</content>';
            }
        }

        if (isset($item['enclosures'])) {
            foreach ($item['enclosures'] as $enc) {
                $attrs = [
                    'rel="enclosure"',
                    'href="'.self::escapeAttr($enc['url']).'"',
                    'type="'.self::escapeAttr($enc['type'] ?? 'application/octet-stream').'"',
                ];
                if (isset($enc['length']) && is_finite((float) $enc['length'])) {
                    $attrs[] = 'length="'.self::escapeAttr(self::formatJsNumber($enc['length'])).'"';
                }
                if (isset($enc['title']) && $enc['title'] !== '') {
                    $attrs[] = 'title="'.self::escapeAttr($enc['title']).'"';
                }
                $lines[] = '<link '.implode(' ', $attrs).'/>';
            }
        }

        if (! $pretty) {
            return '<entry>'.implode('', $lines).'</entry>';
        }

        return "<entry>\n".self::indent(implode("\n", $lines), 2)."\n</entry>";
    }

    /**
     * @param  FeedAuthor  $author
     * @return array<string,string>
     */
    private static function jsonAuthor(array $author): array
    {
        $out = [];
        if ($author['name'] !== '') {
            $out['name'] = $author['name'];
        }
        if (isset($author['url']) && $author['url'] !== '') {
            $out['url'] = $author['url'];
        }
        if (isset($author['avatarUrl']) && $author['avatarUrl'] !== '') {
            $out['avatar'] = $author['avatarUrl'];
        }

        return $out;
    }

    private static function parseDate(DateTimeInterface|string|null $value): ?DateTimeImmutable
    {
        if ($value === null) {
            return null;
        }
        if ($value instanceof DateTimeInterface) {
            return DateTimeImmutable::createFromInterface($value)->setTimezone(new DateTimeZone('UTC'));
        }
        if (trim($value) === '') {
            return null;
        }
        try {
            return (new DateTimeImmutable($value, new DateTimeZone('UTC')))->setTimezone(new DateTimeZone('UTC'));
        } catch (Throwable) {
            return null;
        }
    }

    private static function formatJsNumber(int|float $n): string
    {
        if (is_int($n)) {
            return (string) $n;
        }
        if (floor($n) === $n) {
            return (string) (int) $n;
        }

        return (string) $n;
    }

    private static function djb2Hash(string $s): string
    {
        // Match JS charCodeAt (UTF-16 code units) with 32-bit bitwise XOR semantics.
        $utf16 = mb_convert_encoding($s, 'UTF-16LE', 'UTF-8');
        $len = strlen($utf16);
        $h = 5381;
        for ($i = 0; $i < $len; $i += 2) {
            $codeUnit = ord($utf16[$i]) | (ord($utf16[$i + 1]) << 8);
            $h = (($h * 33) ^ $codeUnit) & 0xFFFFFFFF;
        }

        return base_convert((string) $h, 10, 36);
    }
}
