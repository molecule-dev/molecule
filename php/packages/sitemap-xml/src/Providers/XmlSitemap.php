<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;

final class XmlSitemap
{
    private const XML = '<?xml version="1.0" encoding="UTF-8"?>';

    private const NS = 'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"';

    /** @var list<array<string,mixed>> */
    private array $urls = [];

    private string $indent;

    private string $nl;

    public function __construct(bool $pretty = false, private readonly ?string $xslUrl = null)
    {
        $this->indent = $pretty ? '  ' : '';
        $this->nl = $pretty ? "\n" : '';
    }

    public static function escapeXml(string $value): string
    {
        return htmlspecialchars($value, ENT_QUOTES | ENT_XML1, 'UTF-8');
    }

    /** @param array<string,string> $attributes */
    private static function attrs(array $attributes): string
    {
        $pairs = [];
        foreach ($attributes as $key => $value) {
            $pairs[] = $key.'="'.self::escapeXml($value).'"';
        }

        return ' '.implode(' ', $pairs);
    }

    /** @param array<string,string>|null $attributes */
    public static function xmlElement(string $tag, ?string $content = null, ?array $attributes = null): string
    {
        if ($content === null || $content === '') {
            return '';
        }

        return '<'.$tag.($attributes === null ? '' : self::attrs($attributes)).'>'.self::escapeXml($content).'</'.$tag.'>';
    }

    /** @param array<string,string> $attributes */
    public static function xmlSelfClosing(string $tag, array $attributes): string
    {
        return '<'.$tag.self::attrs($attributes).'/>';
    }

    public static function toISODate(string|DateTimeInterface $date): string
    {
        return is_string($date) ? $date : DateTimeImmutable::createFromInterface($date)->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
    }

    public static function toRFC822(string|DateTimeInterface $date): string
    {
        $ts = is_string($date) ? strtotime($date) : $date->getTimestamp();

        return $ts === false ? 'Invalid Date' : gmdate('D, d M Y H:i:s \G\M\T', $ts);
    }

    /** @param list<string> $lines */
    public static function joinLines(array $lines, string $indent, int $level): string
    {
        $prefix = str_repeat($indent, $level);

        return implode("\n", array_map(static fn (string $line) => $prefix.$line, array_filter($lines, static fn (string $line) => $line !== '')));
    }

    /** @param array<string,mixed> $record
     * @param list<string> $names
     * @return list<string> */
    private function fields(array $record, array $names, string $prefix = ''): array
    {
        $lines = [];
        foreach ($names as $key) {
            if (! isset($record[$key]) || $record[$key] === '') {
                continue;
            }
            $value = match ($key) {
                'updated','lastmod' => self::toISODate($record[$key]),
                'pubDate' => self::toRFC822($record[$key]),
                default => (string) $record[$key],
            };
            $lines[] = self::xmlElement($prefix.$key, $value);
        }

        return $lines;
    }

    /** @param list<string> $lines */
    private function block(string $tag, array $lines, int $level, bool $nested = false): string
    {
        $prefix = str_repeat($this->indent, $level);

        return ($nested ? '' : $prefix)."<$tag>".$this->nl.self::joinLines($lines, $this->indent, $level + 1).$this->nl.$prefix."</$tag>";
    }

    /** @param array<string,mixed> $url */
    public function addUrl(array $url): void
    {
        $this->urls[] = $url;
    }

    public function generate(): string
    {
        $xsl = $this->xslUrl ? $this->nl.'<?xml-stylesheet type="text/xsl" href="'.self::escapeXml($this->xslUrl).'"?>' : '';
        $entries = [];
        $ns = self::NS;
        if (array_any($this->urls, static fn ($u) => ! empty($u['alternates']))) {
            $ns .= ' xmlns:xhtml="http://www.w3.org/1999/xhtml"';
        }
        if (array_any($this->urls, static fn ($u) => ! empty($u['images']))) {
            $ns .= ' xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"';
        }
        foreach ($this->urls as $url) {
            $lines = $this->fields($url, ['loc', 'lastmod', 'changefreq', 'priority']);
            foreach ($url['alternates'] ?? [] as $alt) {
                $lines[] = self::xmlSelfClosing('xhtml:link', ['rel' => 'alternate', 'hreflang' => $alt['hreflang'], 'href' => $alt['href']]);
            }
            foreach ($url['images'] ?? [] as $img) {
                $lines[] = $this->block('image:image', $this->fields($img, ['loc', 'caption', 'title'], 'image:'), 3, true);
            }
            $entries[] = $this->block('url', $lines, 1);
        }
        $this->urls = [];

        return self::XML.$xsl.$this->nl."<urlset $ns>".$this->nl.implode($this->nl, $entries).$this->nl.'</urlset>';
    }

    /** @param list<string> $sitemaps */
    public function generateIndex(array $sitemaps): string
    {
        $entries = array_map(fn (string $loc) => $this->block('sitemap', [self::xmlElement('loc', $loc)], 1), $sitemaps);

        return self::XML.$this->nl.'<sitemapindex '.self::NS.'>'.$this->nl.implode($this->nl, $entries).$this->nl.'</sitemapindex>';
    }

    /** @param array<string,mixed> $feed */
    public function rss(array $feed): string
    {
        $parts = [self::joinLines($this->fields($feed, ['title', 'description', 'link', 'language']), $this->indent, 2)];
        foreach ($feed['items'] as $item) {
            $item['guid'] ??= $item['link'];
            $lines = $this->fields($item, ['title', 'description', 'link', 'pubDate', 'guid', 'author']);
            foreach ($item['categories'] ?? [] as $cat) {
                $lines[] = self::xmlElement('category', $cat);
            }
            $parts[] = $this->block('item', $lines, 2);
        }

        return implode($this->nl, [self::XML, '<rss version="2.0">', $this->indent.'<channel>', ...$parts, $this->indent.'</channel>', '</rss>']);
    }

    /** @param array<string,mixed> $feed */
    public function atom(array $feed): string
    {
        $lines = $this->fields($feed, ['title', 'subtitle']);
        $lines[] = self::xmlSelfClosing('link', ['href' => $feed['link']]);
        array_push($lines, ...$this->fields($feed, ['id', 'updated']));
        if (isset($feed['author'])) {
            $lines[] = $this->block('author', $this->fields($feed['author'], ['name', 'email', 'uri']), 1, true);
        }
        $parts = [self::joinLines($lines, $this->indent, 1)];
        foreach ($feed['entries'] as $entry) {
            $entry['id'] ??= $entry['link'];
            $lines = [self::xmlElement('title', $entry['title']), self::xmlSelfClosing('link', ['href' => $entry['link']]), ...$this->fields($entry, ['id', 'updated', 'summary'])];
            $lines[] = self::xmlElement('content', $entry['content'] ?? null, ['type' => 'html']);
            if (isset($entry['author'])) {
                $lines[] = $this->block('author', $this->fields($entry['author'], ['name', 'email', 'uri']), 3, true);
            }
            foreach ($entry['categories'] ?? [] as $cat) {
                $lines[] = self::xmlSelfClosing('category', ['term' => $cat]);
            }
            $parts[] = $this->block('entry', $lines, 1);
        }

        return implode($this->nl, [self::XML, '<feed xmlns="http://www.w3.org/2005/Atom">', ...$parts, '</feed>']);
    }
}
