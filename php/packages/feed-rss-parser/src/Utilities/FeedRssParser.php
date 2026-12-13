<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use DateTimeImmutable;
use DateTimeZone;
use DOMDocument;
use DOMElement;
use JsonException;
use Throwable;

/**
 * Pure-function feed parser for RSS 2.0, Atom 1.0, RSS 1.0 (RDF), and JSON Feed 1.0/1.1.
 *
 * @phpstan-type FeedEnclosure array{url:string,type?:string,length?:int|float,title?:string,durationSeconds?:int|float}
 * @phpstan-type NormalizedFeed array{
 *   title:string,
 *   description?:string,
 *   link?:string,
 *   feedUrl?:string,
 *   language?:string,
 *   updatedAt?:string,
 *   author?:string,
 *   copyright?:string,
 *   imageUrl?:string,
 *   format:string
 * }
 * @phpstan-type NormalizedFeedItem array{
 *   id:string,
 *   title:string,
 *   link?:string,
 *   summary?:string,
 *   content?:string,
 *   author?:string,
 *   publishedAt?:string,
 *   updatedAt?:string,
 *   categories?:list<string>,
 *   enclosures?:list<FeedEnclosure>
 * }
 * @phpstan-type ParsedFeed array{feed:NormalizedFeed,items:list<NormalizedFeedItem>}
 * @phpstan-type ParseFeedOptions array{contentType?:string,format?:string,sanitizeHtml?:bool}
 */
final class FeedRssParser
{
    /** @var array<string,bool> */
    private const array ARRAY_TAGS = [
        'item' => true,
        'entry' => true,
        'link' => true,
        'category' => true,
        'enclosure' => true,
        'author' => true,
        'itunes:category' => true,
    ];

    public static function detectFeedFormat(string $body, ?string $contentType = null): ?string
    {
        $ctLower = strtolower($contentType ?? '');
        $trimmed = ltrim($body);
        if (str_contains($ctLower, 'json') || str_starts_with($trimmed, '{') || str_starts_with($trimmed, '[')) {
            return 'json-feed';
        }
        $head = substr($trimmed, 0, 2048);
        if (preg_match('/<rss\b/i', $head) === 1) {
            return 'rss-2.0';
        }
        if (preg_match('/<feed\b/i', $head) === 1) {
            return 'atom-1.0';
        }
        if (preg_match('/<rdf:RDF\b/i', $head) === 1 || preg_match('/<RDF\b/i', $head) === 1) {
            return 'rdf-1.0';
        }

        return null;
    }

    /**
     * @param  ParseFeedOptions  $options
     * @return ParsedFeed
     */
    public static function parseFeed(string $body, array $options = []): array
    {
        if (trim($body) === '') {
            throw new FeedParseError('Feed body is empty');
        }
        $sanitize = ($options['sanitizeHtml'] ?? true) !== false;
        $format = $options['format'] ?? self::detectFeedFormat($body, $options['contentType'] ?? null);
        if ($format === null || $format === '') {
            throw new FeedParseError('Unable to detect feed format — pass options.format to override');
        }

        if ($format === 'json-feed') {
            return self::parseJsonFeed($body, $sanitize);
        }

        $doc = self::parseXml($body, $format);

        return match ($format) {
            'rss-2.0' => self::parseRss($doc, $sanitize),
            'atom-1.0' => self::parseAtom($doc, $sanitize),
            'rdf-1.0' => self::parseRdf($doc, $sanitize),
            default => throw new FeedParseError("Unsupported feed format: {$format}"),
        };
    }

    public static function sanitizeHtml(?string $html): ?string
    {
        if ($html === null) {
            return null;
        }
        $out = $html;
        $out = (string) preg_replace('/<script\b[^>]*>[\s\S]*?<\/script\s*>/i', '', $out);
        $out = (string) preg_replace('/<script\b[^>]*>/i', '', $out);
        $out = (string) preg_replace('/<\/script\s*>/i', '', $out);
        $out = (string) preg_replace('/<style\b[^>]*>[\s\S]*?<\/style\s*>/i', '', $out);
        $out = (string) preg_replace('/<style\b[^>]*>/i', '', $out);
        $out = (string) preg_replace('/<\/style\s*>/i', '', $out);
        $out = (string) preg_replace('/\son[a-z]+\s*=\s*("[^"]*"|\'[^\']*\'|[^\s>]+)/i', '', $out);
        $out = (string) preg_replace('/(\s(?:href|src|xlink:href|action|formaction))\s*=\s*("|\')\s*javascript:[^"\']*\2/i', '$1=$2#$2', $out);

        return $out;
    }

    /**
     * @return array<string,mixed>
     */
    private static function parseXml(string $body, string $format): array
    {
        $prev = libxml_use_internal_errors(true);
        libxml_clear_errors();
        $dom = new DOMDocument('1.0', 'UTF-8');
        $loaded = $dom->loadXML($body, LIBXML_NOCDATA | LIBXML_NONET | LIBXML_COMPACT);
        $errors = libxml_get_errors();
        libxml_clear_errors();
        libxml_use_internal_errors($prev);

        if (! $loaded || $dom->documentElement === null) {
            $msg = $errors !== [] ? trim($errors[0]->message) : 'Malformed XML';
            throw new FeedParseError("XML parse error: {$msg}", $format);
        }

        $root = $dom->documentElement;

        return [$root->nodeName => self::domElementToValue($root)];
    }

    private static function domElementToValue(DOMElement $el): mixed
    {
        /** @var array<string,mixed> $attrs */
        $attrs = [];
        if ($el->hasAttributes()) {
            foreach ($el->attributes as $attr) {
                $name = $attr->prefix !== '' ? $attr->prefix.':'.$attr->localName : $attr->nodeName;
                $attrs['@_'.$name] = trim($attr->value);
            }
        }

        /** @var array<string,mixed> $children */
        $children = [];
        $text = '';
        $hasElementChild = false;

        foreach ($el->childNodes as $child) {
            if ($child instanceof DOMElement) {
                $hasElementChild = true;
                $name = $child->nodeName;
                $val = self::domElementToValue($child);
                if (array_key_exists($name, $children)) {
                    if (! is_array($children[$name]) || ! array_is_list($children[$name])) {
                        $children[$name] = [$children[$name]];
                    }
                    $children[$name][] = $val;
                } elseif (isset(self::ARRAY_TAGS[$name])) {
                    $children[$name] = [$val];
                } else {
                    $children[$name] = $val;
                }
            } elseif ($child->nodeType === XML_TEXT_NODE || $child->nodeType === XML_CDATA_SECTION_NODE) {
                $text .= $child->nodeValue ?? '';
            }
        }

        $trimmedText = trim($text);
        if (! $hasElementChild && $attrs === []) {
            return $trimmedText;
        }

        $result = array_merge($attrs, $children);
        if ($trimmedText !== '') {
            $result['#text'] = $trimmedText;
        }

        return $result;
    }

    /**
     * @param  array<string,mixed>  $doc
     * @return ParsedFeed
     */
    private static function parseRss(array $doc, bool $sanitize): array
    {
        $rss = is_array($doc['rss'] ?? null) ? $doc['rss'] : [];
        $channel = is_array($rss['channel'] ?? null) ? $rss['channel'] : [];

        $feed = [
            'title' => self::textOf($channel['title'] ?? null) ?? '',
            'format' => 'rss-2.0',
        ];
        if (($v = self::textOf($channel['description'] ?? null)) !== null) {
            $feed['description'] = $v;
        }
        if (($v = self::extractRssLink($channel)) !== null) {
            $feed['link'] = $v;
        }
        if (($v = self::textOf($channel['language'] ?? null)) !== null) {
            $feed['language'] = $v;
        }
        if (($v = self::toIsoDate(self::textOf($channel['lastBuildDate'] ?? null)) ?? self::toIsoDate(self::textOf($channel['pubDate'] ?? null))) !== null) {
            $feed['updatedAt'] = $v;
        }
        if (($v = self::textOf($channel['managingEditor'] ?? null) ?? self::textOf($channel['itunes:author'] ?? null)) !== null) {
            $feed['author'] = $v;
        }
        if (($v = self::textOf($channel['copyright'] ?? null)) !== null) {
            $feed['copyright'] = $v;
        }
        if (($v = self::extractRssImage($channel)) !== null) {
            $feed['imageUrl'] = $v;
        }
        if (($v = self::attrOf($channel['atom:link'] ?? $channel['atom10:link'] ?? null, 'href')) !== null) {
            $feed['feedUrl'] = $v;
        }

        $rawItems = self::toArray($channel['item'] ?? null);
        $items = [];
        foreach ($rawItems as $raw) {
            if (is_array($raw)) {
                $items[] = self::buildRssItem($raw, $sanitize);
            }
        }

        return ['feed' => $feed, 'items' => $items];
    }

    /** @param array<string,mixed> $channel */
    private static function extractRssLink(array $channel): ?string
    {
        $link = $channel['link'] ?? null;
        if (is_array($link) && array_is_list($link)) {
            foreach ($link as $candidate) {
                $text = self::textOf($candidate);
                if ($text !== null) {
                    return $text;
                }
            }

            return null;
        }
        if (is_string($link)) {
            $trimmed = trim($link);

            return $trimmed === '' ? null : $trimmed;
        }

        return self::textOf($link);
    }

    /** @param array<string,mixed> $channel */
    private static function extractRssImage(array $channel): ?string
    {
        $image = $channel['image'] ?? null;
        if (is_array($image)) {
            $url = self::textOf($image['url'] ?? null);
            if ($url !== null) {
                return $url;
            }
        }
        $itunesImage = $channel['itunes:image'] ?? null;
        if ($itunesImage !== null) {
            $href = self::attrOf($itunesImage, 'href');
            if ($href !== null) {
                return $href;
            }
        }

        return null;
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return NormalizedFeedItem
     */
    private static function buildRssItem(array $raw, bool $sanitize): array
    {
        $title = self::textOf($raw['title'] ?? null) ?? '';
        $link = self::extractRssLink($raw);
        $guid = self::textOf($raw['guid'] ?? null);
        $publishedAt = self::toIsoDate(self::textOf($raw['pubDate'] ?? null));
        $updatedAt = self::toIsoDate(
            self::textOf($raw['atom:updated'] ?? null)
                ?? self::textOf($raw['dc:date'] ?? null)
                ?? self::textOf($raw['updated'] ?? null)
        );

        $rawSummary = self::textOf($raw['description'] ?? null);
        $rawContent = self::textOf($raw['content:encoded'] ?? null)
            ?? self::textOf($raw['content'] ?? null)
            ?? self::textOf($raw['xhtml:body'] ?? null);

        $summary = $sanitize ? self::sanitizeHtml($rawSummary) : $rawSummary;
        $content = $sanitize ? self::sanitizeHtml($rawContent) : $rawContent;
        $author = self::textOf($raw['author'] ?? null)
            ?? self::textOf($raw['dc:creator'] ?? null)
            ?? self::textOf($raw['itunes:author'] ?? null);

        $categories = self::extractRssCategories($raw);
        $enclosures = self::extractRssEnclosures($raw);
        $id = $guid ?? $link ?? self::synthesizeItemId($title, $publishedAt);

        $item = ['id' => $id, 'title' => $title];
        if ($link !== null && $link !== '') {
            $item['link'] = $link;
        }
        if ($summary !== null && $summary !== '') {
            $item['summary'] = $summary;
        }
        if ($content !== null && $content !== '') {
            $item['content'] = $content;
        }
        if ($author !== null && $author !== '') {
            $item['author'] = $author;
        }
        if ($publishedAt !== null && $publishedAt !== '') {
            $item['publishedAt'] = $publishedAt;
        }
        if ($updatedAt !== null && $updatedAt !== '') {
            $item['updatedAt'] = $updatedAt;
        }
        if ($categories !== []) {
            $item['categories'] = $categories;
        }
        if ($enclosures !== []) {
            $item['enclosures'] = $enclosures;
        }

        return $item;
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return list<string>
     */
    private static function extractRssCategories(array $raw): array
    {
        $out = [];
        foreach (self::toArray($raw['category'] ?? null) as $cat) {
            $text = self::textOf($cat);
            if ($text !== null) {
                $out[] = $text;
            }
        }
        foreach (self::toArray($raw['itunes:category'] ?? null) as $cat) {
            $text = self::attrOf($cat, 'text');
            if ($text !== null) {
                $out[] = $text;
            }
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return list<FeedEnclosure>
     */
    private static function extractRssEnclosures(array $raw): array
    {
        $out = [];
        $itunesDuration = self::parseItunesDuration(self::textOf($raw['itunes:duration'] ?? null));
        foreach (self::toArray($raw['enclosure'] ?? null) as $enc) {
            $url = self::attrOf($enc, 'url');
            if ($url === null) {
                continue;
            }
            $length = self::attrOf($enc, 'length');
            $type = self::attrOf($enc, 'type');
            $enclosure = ['url' => $url];
            if ($type !== null) {
                $enclosure['type'] = $type;
            }
            if ($length !== null && is_numeric($length)) {
                $n = str_contains($length, '.') ? (float) $length : (int) $length;
                if (is_finite((float) $n) && $n >= 0) {
                    $enclosure['length'] = $n;
                }
            }
            if ($itunesDuration !== null) {
                $enclosure['durationSeconds'] = $itunesDuration;
            }
            $out[] = $enclosure;
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $doc
     * @return ParsedFeed
     */
    private static function parseAtom(array $doc, bool $sanitize): array
    {
        $atom = is_array($doc['feed'] ?? null) ? $doc['feed'] : [];
        $links = self::toArray($atom['link'] ?? null);
        $alternateLink = self::pickAtomLink($links, 'alternate') ?? self::pickAtomLink($links, null);
        $selfLink = self::pickAtomLink($links, 'self');
        $updated = self::toIsoDate(self::textOf($atom['updated'] ?? null));
        $language = self::attrOf($atom, 'xml:lang')
            ?? self::textOf($atom['language'] ?? null)
            ?? (is_string($atom['@_xml:lang'] ?? null) ? $atom['@_xml:lang'] : null);

        $feed = [
            'title' => self::textOf($atom['title'] ?? null) ?? '',
            'format' => 'atom-1.0',
        ];
        if (($v = self::textOf($atom['subtitle'] ?? null) ?? self::textOf($atom['summary'] ?? null)) !== null) {
            $feed['description'] = $v;
        }
        if ($alternateLink !== null) {
            $feed['link'] = $alternateLink;
        }
        if ($selfLink !== null) {
            $feed['feedUrl'] = $selfLink;
        }
        if ($language !== null) {
            $feed['language'] = $language;
        }
        if ($updated !== null) {
            $feed['updatedAt'] = $updated;
        }
        if (($v = self::extractAtomAuthor($atom['author'] ?? null)) !== null) {
            $feed['author'] = $v;
        }
        if (($v = self::textOf($atom['rights'] ?? null)) !== null) {
            $feed['copyright'] = $v;
        }
        if (($v = self::textOf($atom['logo'] ?? null) ?? self::textOf($atom['icon'] ?? null)) !== null) {
            $feed['imageUrl'] = $v;
        }

        $rawEntries = self::toArray($atom['entry'] ?? null);
        $items = [];
        foreach ($rawEntries as $raw) {
            if (is_array($raw)) {
                $items[] = self::buildAtomEntry($raw, $sanitize);
            }
        }

        return ['feed' => $feed, 'items' => $items];
    }

    /** @param list<mixed> $links */
    private static function pickAtomLink(array $links, ?string $rel): ?string
    {
        foreach ($links as $link) {
            if (is_string($link)) {
                if ($rel === null || $rel === 'alternate') {
                    $trimmed = trim($link);
                    if ($trimmed !== '') {
                        return $trimmed;
                    }
                }

                continue;
            }
            if (is_array($link)) {
                $linkRel = is_string($link['@_rel'] ?? null) && $link['@_rel'] !== '' ? $link['@_rel'] : 'alternate';
                $href = is_string($link['@_href'] ?? null) ? $link['@_href'] : null;
                if ($href === null || $href === '') {
                    continue;
                }
                if ($rel === null && $linkRel === 'alternate') {
                    return $href;
                }
                if ($rel !== null && $linkRel === $rel) {
                    return $href;
                }
            }
        }

        return null;
    }

    private static function extractAtomAuthor(mixed $value): ?string
    {
        if ($value === null) {
            return null;
        }
        $candidate = is_array($value) && array_is_list($value) ? ($value[0] ?? null) : $value;
        if (is_string($candidate)) {
            $trimmed = trim($candidate);

            return $trimmed === '' ? null : $trimmed;
        }
        if (is_array($candidate)) {
            return self::textOf($candidate['name'] ?? null) ?? self::textOf($candidate['email'] ?? null);
        }

        return null;
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return NormalizedFeedItem
     */
    private static function buildAtomEntry(array $raw, bool $sanitize): array
    {
        $title = self::textOf($raw['title'] ?? null) ?? '';
        $links = self::toArray($raw['link'] ?? null);
        $link = self::pickAtomLink($links, 'alternate') ?? self::pickAtomLink($links, null);
        $guid = self::textOf($raw['id'] ?? null);
        $publishedAt = self::toIsoDate(self::textOf($raw['published'] ?? null) ?? self::textOf($raw['issued'] ?? null));
        $updatedAt = self::toIsoDate(self::textOf($raw['updated'] ?? null) ?? self::textOf($raw['modified'] ?? null));

        $rawSummary = self::textOf($raw['summary'] ?? null);
        $rawContent = self::textOf($raw['content'] ?? null);
        $summary = $sanitize ? self::sanitizeHtml($rawSummary) : $rawSummary;
        $content = $sanitize ? self::sanitizeHtml($rawContent) : $rawContent;
        $author = self::extractAtomAuthor($raw['author'] ?? null);

        $categories = [];
        foreach (self::toArray($raw['category'] ?? null) as $cat) {
            $term = self::attrOf($cat, 'term') ?? self::attrOf($cat, 'label') ?? self::textOf($cat);
            if ($term !== null) {
                $categories[] = $term;
            }
        }

        $enclosures = [];
        foreach ($links as $lnk) {
            if (! is_array($lnk) || ($lnk['@_rel'] ?? null) !== 'enclosure') {
                continue;
            }
            $url = is_string($lnk['@_href'] ?? null) ? $lnk['@_href'] : null;
            if ($url === null || $url === '') {
                continue;
            }
            $enclosure = ['url' => $url];
            $type = is_string($lnk['@_type'] ?? null) ? $lnk['@_type'] : null;
            if ($type !== null && $type !== '') {
                $enclosure['type'] = $type;
            }
            $length = is_string($lnk['@_length'] ?? null) ? $lnk['@_length'] : null;
            if ($length !== null && $length !== '' && is_numeric($length)) {
                $n = str_contains($length, '.') ? (float) $length : (int) $length;
                if (is_finite((float) $n) && $n >= 0) {
                    $enclosure['length'] = $n;
                }
            }
            $encTitle = is_string($lnk['@_title'] ?? null) ? $lnk['@_title'] : null;
            if ($encTitle !== null && $encTitle !== '') {
                $enclosure['title'] = $encTitle;
            }
            $enclosures[] = $enclosure;
        }

        $id = $guid ?? $link ?? self::synthesizeItemId($title, $publishedAt);
        $item = ['id' => $id, 'title' => $title];
        if ($link !== null && $link !== '') {
            $item['link'] = $link;
        }
        if ($summary !== null && $summary !== '') {
            $item['summary'] = $summary;
        }
        if ($content !== null && $content !== '') {
            $item['content'] = $content;
        }
        if ($author !== null && $author !== '') {
            $item['author'] = $author;
        }
        if ($publishedAt !== null && $publishedAt !== '') {
            $item['publishedAt'] = $publishedAt;
        }
        if ($updatedAt !== null && $updatedAt !== '') {
            $item['updatedAt'] = $updatedAt;
        }
        if ($categories !== []) {
            $item['categories'] = $categories;
        }
        if ($enclosures !== []) {
            $item['enclosures'] = $enclosures;
        }

        return $item;
    }

    /**
     * @param  array<string,mixed>  $doc
     * @return ParsedFeed
     */
    private static function parseRdf(array $doc, bool $sanitize): array
    {
        $rdf = is_array($doc['rdf:RDF'] ?? null) ? $doc['rdf:RDF'] : (is_array($doc['RDF'] ?? null) ? $doc['RDF'] : []);
        $channel = is_array($rdf['channel'] ?? null) ? $rdf['channel'] : [];

        $feed = [
            'title' => self::textOf($channel['title'] ?? null) ?? '',
            'format' => 'rdf-1.0',
        ];
        if (($v = self::textOf($channel['description'] ?? null)) !== null) {
            $feed['description'] = $v;
        }
        if (($v = self::firstText($channel['link'] ?? null)) !== null) {
            $feed['link'] = $v;
        }
        if (($v = self::textOf($channel['dc:language'] ?? null) ?? self::textOf($channel['language'] ?? null)) !== null) {
            $feed['language'] = $v;
        }
        if (($v = self::toIsoDate(self::textOf($channel['dc:date'] ?? null) ?? self::textOf($channel['lastBuildDate'] ?? null))) !== null) {
            $feed['updatedAt'] = $v;
        }
        if (($v = self::textOf($channel['dc:creator'] ?? null) ?? self::textOf($channel['managingEditor'] ?? null)) !== null) {
            $feed['author'] = $v;
        }
        if (($v = self::textOf($channel['dc:rights'] ?? null) ?? self::textOf($channel['copyright'] ?? null)) !== null) {
            $feed['copyright'] = $v;
        }

        $rawItems = self::toArray($rdf['item'] ?? null);
        $items = [];
        foreach ($rawItems as $raw) {
            if (! is_array($raw)) {
                continue;
            }
            $title = self::textOf($raw['title'] ?? null) ?? '';
            $link = self::firstText($raw['link'] ?? null);
            $publishedAt = self::toIsoDate(self::textOf($raw['dc:date'] ?? null) ?? self::textOf($raw['pubDate'] ?? null));
            $rawSummary = self::textOf($raw['description'] ?? null);
            $rawContent = self::textOf($raw['content:encoded'] ?? null);
            $summary = $sanitize ? self::sanitizeHtml($rawSummary) : $rawSummary;
            $content = $sanitize ? self::sanitizeHtml($rawContent) : $rawContent;
            $author = self::textOf($raw['dc:creator'] ?? null);

            $categories = [];
            foreach (self::toArray($raw['dc:subject'] ?? null) as $cat) {
                $text = self::textOf($cat);
                if ($text !== null) {
                    $categories[] = $text;
                }
            }
            foreach (self::toArray($raw['category'] ?? null) as $cat) {
                $text = self::textOf($cat);
                if ($text !== null) {
                    $categories[] = $text;
                }
            }

            $id = $link ?? self::synthesizeItemId($title, $publishedAt);
            $item = ['id' => $id, 'title' => $title];
            if ($link !== null && $link !== '') {
                $item['link'] = $link;
            }
            if ($summary !== null && $summary !== '') {
                $item['summary'] = $summary;
            }
            if ($content !== null && $content !== '') {
                $item['content'] = $content;
            }
            if ($author !== null && $author !== '') {
                $item['author'] = $author;
            }
            if ($publishedAt !== null && $publishedAt !== '') {
                $item['publishedAt'] = $publishedAt;
            }
            if ($categories !== []) {
                $item['categories'] = $categories;
            }
            $items[] = $item;
        }

        return ['feed' => $feed, 'items' => $items];
    }

    /** @return ParsedFeed */
    private static function parseJsonFeed(string $body, bool $sanitize): array
    {
        try {
            $parsed = json_decode($body, true, 512, JSON_THROW_ON_ERROR);
        } catch (JsonException $e) {
            throw new FeedParseError('Invalid JSON Feed body: '.$e->getMessage(), 'json-feed');
        }
        if (! is_array($parsed)) {
            throw new FeedParseError('JSON Feed body is not an object', 'json-feed');
        }

        $feed = [
            'title' => is_string($parsed['title'] ?? null) ? $parsed['title'] : '',
            'format' => 'json-feed',
        ];
        if (($v = self::stringOrNull($parsed['description'] ?? null)) !== null) {
            $feed['description'] = $v;
        }
        if (($v = self::stringOrNull($parsed['home_page_url'] ?? null)) !== null) {
            $feed['link'] = $v;
        }
        if (($v = self::stringOrNull($parsed['feed_url'] ?? null)) !== null) {
            $feed['feedUrl'] = $v;
        }
        if (($v = self::stringOrNull($parsed['language'] ?? null)) !== null) {
            $feed['language'] = $v;
        }
        if (($v = self::extractJsonAuthor($parsed['author'] ?? $parsed['authors'] ?? null)) !== null) {
            $feed['author'] = $v;
        }
        if (($v = self::stringOrNull($parsed['icon'] ?? null) ?? self::stringOrNull($parsed['favicon'] ?? null)) !== null) {
            $feed['imageUrl'] = $v;
        }

        $rawItems = is_array($parsed['items'] ?? null) ? $parsed['items'] : [];
        $items = [];
        foreach ($rawItems as $raw) {
            if (is_array($raw)) {
                $items[] = self::buildJsonFeedItem($raw, $sanitize);
            }
        }

        return ['feed' => $feed, 'items' => $items];
    }

    private static function stringOrNull(mixed $value): ?string
    {
        if (! is_string($value)) {
            return null;
        }
        $trimmed = trim($value);

        return $trimmed === '' ? null : $trimmed;
    }

    private static function extractJsonAuthor(mixed $value): ?string
    {
        if ($value === null || $value === '' || $value === []) {
            return null;
        }
        if (is_array($value) && array_is_list($value)) {
            return self::extractJsonAuthor($value[0] ?? null);
        }
        if (is_array($value)) {
            return self::stringOrNull($value['name'] ?? null) ?? self::stringOrNull($value['url'] ?? null);
        }

        return self::stringOrNull($value);
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return NormalizedFeedItem
     */
    private static function buildJsonFeedItem(array $raw, bool $sanitize): array
    {
        $title = self::stringOrNull($raw['title'] ?? null) ?? '';
        $link = self::stringOrNull($raw['url'] ?? null) ?? self::stringOrNull($raw['external_url'] ?? null);
        $guid = self::stringOrNull($raw['id'] ?? null);
        $publishedAt = self::toIsoDate(self::stringOrNull($raw['date_published'] ?? null));
        $updatedAt = self::toIsoDate(self::stringOrNull($raw['date_modified'] ?? null));

        $rawSummary = self::stringOrNull($raw['summary'] ?? null);
        $rawContent = self::stringOrNull($raw['content_html'] ?? null) ?? self::stringOrNull($raw['content_text'] ?? null);
        $summary = $sanitize ? self::sanitizeHtml($rawSummary) : $rawSummary;
        $content = $sanitize ? self::sanitizeHtml($rawContent) : $rawContent;
        $author = self::extractJsonAuthor($raw['author'] ?? $raw['authors'] ?? null);

        $tags = [];
        if (is_array($raw['tags'] ?? null)) {
            foreach ($raw['tags'] as $t) {
                if (is_string($t) && $t !== '') {
                    $tags[] = $t;
                }
            }
        }

        $enclosures = [];
        if (is_array($raw['attachments'] ?? null)) {
            foreach ($raw['attachments'] as $att) {
                if (! is_array($att)) {
                    continue;
                }
                $url = self::stringOrNull($att['url'] ?? null);
                if ($url === null) {
                    continue;
                }
                $enclosure = ['url' => $url];
                $mime = self::stringOrNull($att['mime_type'] ?? null);
                if ($mime !== null) {
                    $enclosure['type'] = $mime;
                }
                $sizeBytes = $att['size_in_bytes'] ?? null;
                if ((is_int($sizeBytes) || is_float($sizeBytes)) && is_finite((float) $sizeBytes) && $sizeBytes >= 0) {
                    $enclosure['length'] = $sizeBytes;
                }
                $encTitle = self::stringOrNull($att['title'] ?? null);
                if ($encTitle !== null) {
                    $enclosure['title'] = $encTitle;
                }
                $duration = $att['duration_in_seconds'] ?? null;
                if ((is_int($duration) || is_float($duration)) && is_finite((float) $duration) && $duration >= 0) {
                    $enclosure['durationSeconds'] = $duration;
                }
                $enclosures[] = $enclosure;
            }
        }

        $id = $guid ?? $link ?? self::synthesizeItemId($title, $publishedAt);
        $item = ['id' => $id, 'title' => $title];
        if ($link !== null && $link !== '') {
            $item['link'] = $link;
        }
        if ($summary !== null && $summary !== '') {
            $item['summary'] = $summary;
        }
        if ($content !== null && $content !== '') {
            $item['content'] = $content;
        }
        if ($author !== null && $author !== '') {
            $item['author'] = $author;
        }
        if ($publishedAt !== null && $publishedAt !== '') {
            $item['publishedAt'] = $publishedAt;
        }
        if ($updatedAt !== null && $updatedAt !== '') {
            $item['updatedAt'] = $updatedAt;
        }
        if ($tags !== []) {
            $item['categories'] = $tags;
        }
        if ($enclosures !== []) {
            $item['enclosures'] = $enclosures;
        }

        return $item;
    }

    /** @return list<mixed> */
    private static function toArray(mixed $value): array
    {
        if ($value === null) {
            return [];
        }
        if (is_array($value) && array_is_list($value)) {
            return $value;
        }

        return [$value];
    }

    private static function firstText(mixed $value): ?string
    {
        if (is_array($value) && array_is_list($value)) {
            foreach ($value as $candidate) {
                $text = self::textOf($candidate);
                if ($text !== null) {
                    return $text;
                }
            }

            return null;
        }

        return self::textOf($value);
    }

    private static function textOf(mixed $value): ?string
    {
        if ($value === null) {
            return null;
        }
        if (is_string($value)) {
            $trimmed = trim($value);

            return $trimmed === '' ? null : $trimmed;
        }
        if (is_int($value) || is_float($value)) {
            return (string) $value;
        }
        if (is_bool($value)) {
            return $value ? 'true' : 'false';
        }
        if (is_array($value) && array_key_exists('#text', $value)) {
            return self::textOf($value['#text']);
        }

        return null;
    }

    private static function attrOf(mixed $value, string $name): ?string
    {
        if (! is_array($value)) {
            return null;
        }
        $raw = $value['@_'.$name] ?? null;
        if ($raw === null) {
            return null;
        }
        if (is_string($raw)) {
            $trimmed = trim($raw);

            return $trimmed === '' ? null : $trimmed;
        }
        if (is_int($raw) || is_float($raw)) {
            return (string) $raw;
        }
        if (is_bool($raw)) {
            return $raw ? 'true' : 'false';
        }

        return null;
    }

    private static function toIsoDate(?string $value): ?string
    {
        if ($value === null || trim($value) === '') {
            return null;
        }
        try {
            $dt = (new DateTimeImmutable($value, new DateTimeZone('UTC')))->setTimezone(new DateTimeZone('UTC'));

            return $dt->format('Y-m-d\TH:i:s.v\Z');
        } catch (Throwable) {
            return null;
        }
    }

    private static function parseItunesDuration(?string $value): ?int
    {
        if ($value === null) {
            return null;
        }
        $trimmed = trim($value);
        if ($trimmed === '') {
            return null;
        }
        if (preg_match('/^\d+$/', $trimmed) === 1) {
            return (int) $trimmed;
        }
        $parts = array_map('trim', explode(':', $trimmed));
        if (count($parts) === 2 || count($parts) === 3) {
            $nums = [];
            foreach ($parts as $p) {
                if (! is_numeric($p)) {
                    return null;
                }
                $nums[] = (int) $p;
            }
            if (count($nums) === 3) {
                return $nums[0] * 3600 + $nums[1] * 60 + $nums[2];
            }

            return $nums[0] * 60 + $nums[1];
        }

        return null;
    }

    private static function synthesizeItemId(string $title, ?string $publishedAt): string
    {
        return sha1($title."\x01".($publishedAt ?? ''));
    }
}
