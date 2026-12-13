<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Closure;
use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use RangeException;
use Throwable;

/**
 * Pure-function podcast RSS 2.0 serializer with iTunes + Podcast Index namespaces.
 *
 * @phpstan-type PodcastCategory array{text:string,subText?:string}
 * @phpstan-type PodcastOwner array{name:string,email:string}
 * @phpstan-type PodcastTranscript array{url:string,type:string,language?:string,rel?:string}
 * @phpstan-type PodcastEnclosure array{url:string,length:int|float,type:string}
 * @phpstan-type PodcastEpisode array{
 *   guid:string,
 *   title:string,
 *   link?:string,
 *   description?:string,
 *   contentEncoded?:string,
 *   author?:string,
 *   imageUrl?:string,
 *   publishedAt?:string,
 *   durationSeconds?:int|float,
 *   episodeNumber?:int,
 *   seasonNumber?:int,
 *   episodeType?:string,
 *   explicit?:bool,
 *   enclosure:PodcastEnclosure,
 *   transcripts?:list<PodcastTranscript>
 * }
 * @phpstan-type Podcast array{
 *   title:string,
 *   link:string,
 *   description:string,
 *   language?:string,
 *   copyright?:string,
 *   author?:string,
 *   imageUrl?:string,
 *   categories?:list<PodcastCategory>,
 *   explicit?:bool,
 *   type?:string,
 *   owner?:PodcastOwner,
 *   feedUrl?:string,
 *   lastBuildDate?:string,
 *   episodes:list<PodcastEpisode>
 * }
 * @phpstan-type SerializePodcastRssOptions array{
 *   includePodcastNamespace?:bool,
 *   buildDate?:DateTimeInterface|string
 * }
 * @phpstan-type PodcastFeedRequest array{params:array{id:string}}
 * @phpstan-type PodcastFeedResponse array{status:int,headers:array<string,string>,body:string}
 * @phpstan-type CreatePodcastFeedHandlerOptions array{
 *   load:callable(string):(Podcast|null),
 *   serializerOptions?:SerializePodcastRssOptions
 * }
 */
final class FeedPodcast
{
    private const string ITUNES_NS = 'http://www.itunes.com/dtds/podcast-1.0.dtd';

    private const string PODCAST_NS = 'https://podcastindex.org/namespace/1.0';

    private const string ATOM_NS = 'http://www.w3.org/2005/Atom';

    private const string CONTENT_NS = 'http://purl.org/rss/1.0/modules/content/';

    /** @var array<string,string> */
    private const array XML_ESCAPE_MAP = [
        '&' => '&amp;',
        '<' => '&lt;',
        '>' => '&gt;',
        '"' => '&quot;',
        "'" => '&apos;',
    ];

    public static function escapeXml(?string $value): string
    {
        if ($value === null) {
            return '';
        }

        return strtr($value, self::XML_ESCAPE_MAP);
    }

    public static function wrapCdata(?string $value): string
    {
        if ($value === null) {
            return '<![CDATA[]]>';
        }
        $safe = str_replace(']]>', ']]]]><![CDATA[>', $value);

        return '<![CDATA['.$safe.']]>';
    }

    public static function formatItunesDuration(int|float $seconds): string
    {
        if (! is_finite((float) $seconds) || $seconds < 0) {
            $label = is_nan((float) $seconds)
                ? 'NaN'
                : (! is_finite((float) $seconds)
                    ? ($seconds > 0 ? 'Infinity' : '-Infinity')
                    : (string) $seconds);
            throw new RangeException(
                'formatItunesDuration: seconds must be a non-negative finite number, got '.$label
            );
        }

        $total = (int) floor((float) $seconds);
        $hours = intdiv($total, 3600);
        $minutes = intdiv($total % 3600, 60);
        $secs = $total % 60;

        if ($hours > 0) {
            return sprintf('%02d:%02d:%02d', $hours, $minutes, $secs);
        }

        return sprintf('%02d:%02d', $minutes, $secs);
    }

    public static function formatRfc822(DateTimeInterface|string $input): string
    {
        if ($input instanceof DateTimeInterface) {
            $date = DateTimeImmutable::createFromInterface($input)->setTimezone(new DateTimeZone('UTC'));
        } else {
            if (trim($input) === '') {
                throw new RangeException('formatRfc822: invalid date input '.json_encode($input));
            }
            try {
                $date = (new DateTimeImmutable($input, new DateTimeZone('UTC')))->setTimezone(new DateTimeZone('UTC'));
            } catch (Throwable $e) {
                throw new RangeException('formatRfc822: invalid date input '.json_encode($input), previous: $e);
            }
        }

        return $date->format('D, d M Y H:i:s').' GMT';
    }

    /**
     * @param  Podcast  $podcast
     * @param  SerializePodcastRssOptions  $options
     */
    public static function serializePodcastRss(array $podcast, array $options = []): string
    {
        $includePodcastNs = ($options['includePodcastNamespace'] ?? true) !== false;
        if (isset($options['buildDate'])) {
            $buildDate = self::formatRfc822($options['buildDate']);
        } elseif (isset($podcast['lastBuildDate']) && $podcast['lastBuildDate'] !== '') {
            $buildDate = self::formatRfc822($podcast['lastBuildDate']);
        } else {
            $buildDate = self::formatRfc822(new DateTimeImmutable('now', new DateTimeZone('UTC')));
        }

        $namespaces = [
            'xmlns:itunes="'.self::ITUNES_NS.'"',
            'xmlns:atom="'.self::ATOM_NS.'"',
            'xmlns:content="'.self::CONTENT_NS.'"',
        ];
        if ($includePodcastNs) {
            $namespaces[] = 'xmlns:podcast="'.self::PODCAST_NS.'"';
        }

        $channelLines = [];
        $channelLines[] = '<title>'.self::escapeXml($podcast['title']).'</title>';
        $channelLines[] = '<link>'.self::escapeXml($podcast['link']).'</link>';
        $channelLines[] = '<description>'.self::wrapCdata($podcast['description']).'</description>';
        $channelLines[] = '<language>'.self::escapeXml($podcast['language'] ?? 'en').'</language>';
        $channelLines[] = '<lastBuildDate>'.self::escapeXml($buildDate).'</lastBuildDate>';
        $channelLines[] = '<generator>@molecule/api-feed-podcast</generator>';

        if (isset($podcast['copyright']) && $podcast['copyright'] !== '') {
            $channelLines[] = '<copyright>'.self::escapeXml($podcast['copyright']).'</copyright>';
        }

        if (isset($podcast['feedUrl']) && $podcast['feedUrl'] !== '') {
            $channelLines[] = '<atom:link href="'.self::escapeXml($podcast['feedUrl']).'" rel="self" type="application/rss+xml"/>';
        }

        if (isset($podcast['author']) && $podcast['author'] !== '') {
            $channelLines[] = '<itunes:author>'.self::escapeXml($podcast['author']).'</itunes:author>';
        }

        $channelLines[] = '<itunes:summary>'.self::wrapCdata($podcast['description']).'</itunes:summary>';

        if (isset($podcast['imageUrl']) && $podcast['imageUrl'] !== '') {
            $channelLines[] = '<itunes:image href="'.self::escapeXml($podcast['imageUrl']).'"/>';
            $channelLines[] = '<image>';
            $channelLines[] = '<url>'.self::escapeXml($podcast['imageUrl']).'</url>';
            $channelLines[] = '<title>'.self::escapeXml($podcast['title']).'</title>';
            $channelLines[] = '<link>'.self::escapeXml($podcast['link']).'</link>';
            $channelLines[] = '</image>';
        }

        if (isset($podcast['categories'])) {
            foreach ($podcast['categories'] as $category) {
                if (isset($category['subText']) && $category['subText'] !== '') {
                    $channelLines[] = '<itunes:category text="'.self::escapeXml($category['text']).'">';
                    $channelLines[] = '<itunes:category text="'.self::escapeXml($category['subText']).'"/>';
                    $channelLines[] = '</itunes:category>';
                } else {
                    $channelLines[] = '<itunes:category text="'.self::escapeXml($category['text']).'"/>';
                }
            }
        }

        $channelLines[] = '<itunes:explicit>'.(($podcast['explicit'] ?? false) ? 'true' : 'false').'</itunes:explicit>';

        if (isset($podcast['type']) && $podcast['type'] !== '') {
            $channelLines[] = '<itunes:type>'.self::escapeXml($podcast['type']).'</itunes:type>';
        }

        if (isset($podcast['owner'])) {
            $channelLines[] = '<itunes:owner>';
            $channelLines[] = '<itunes:name>'.self::escapeXml($podcast['owner']['name']).'</itunes:name>';
            $channelLines[] = '<itunes:email>'.self::escapeXml($podcast['owner']['email']).'</itunes:email>';
            $channelLines[] = '</itunes:owner>';
        }

        foreach ($podcast['episodes'] as $episode) {
            foreach (self::renderEpisode($episode, $includePodcastNs) as $line) {
                $channelLines[] = $line;
            }
        }

        $xmlLines = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<rss version="2.0" '.implode(' ', $namespaces).'>',
            '<channel>',
            ...$channelLines,
            '</channel>',
            '</rss>',
        ];

        return implode("\n", $xmlLines);
    }

    /**
     * @param  CreatePodcastFeedHandlerOptions  $options
     * @return Closure(PodcastFeedRequest): PodcastFeedResponse
     */
    public static function createPodcastFeedHandler(array $options): Closure
    {
        $load = $options['load'];
        $serializerOptions = $options['serializerOptions'] ?? [];

        return static function (array $req) use ($load, $serializerOptions): array {
            $id = $req['params']['id'];
            $podcast = $load($id);
            if ($podcast === null) {
                return [
                    'status' => 404,
                    'headers' => ['Content-Type' => 'text/plain; charset=utf-8'],
                    'body' => 'Podcast not found',
                ];
            }
            $xml = self::serializePodcastRss($podcast, $serializerOptions);

            return [
                'status' => 200,
                'headers' => ['Content-Type' => 'application/rss+xml; charset=utf-8'],
                'body' => $xml,
            ];
        };
    }

    /**
     * @param  PodcastEpisode  $episode
     * @return list<string>
     */
    private static function renderEpisode(array $episode, bool $includePodcastNs): array
    {
        $lines = [];
        $lines[] = '<item>';
        $lines[] = '<title>'.self::escapeXml($episode['title']).'</title>';
        $lines[] = '<guid isPermaLink="false">'.self::escapeXml($episode['guid']).'</guid>';

        if (isset($episode['link']) && $episode['link'] !== '') {
            $lines[] = '<link>'.self::escapeXml($episode['link']).'</link>';
        }

        if (isset($episode['publishedAt']) && $episode['publishedAt'] !== '') {
            $lines[] = '<pubDate>'.self::escapeXml(self::formatRfc822($episode['publishedAt'])).'</pubDate>';
        }

        if (isset($episode['author']) && $episode['author'] !== '') {
            $lines[] = '<itunes:author>'.self::escapeXml($episode['author']).'</itunes:author>';
        }

        if (array_key_exists('description', $episode)) {
            $lines[] = '<description>'.self::wrapCdata($episode['description']).'</description>';
            $lines[] = '<itunes:summary>'.self::wrapCdata($episode['description']).'</itunes:summary>';
        }

        if (array_key_exists('contentEncoded', $episode)) {
            $lines[] = '<content:encoded>'.self::wrapCdata($episode['contentEncoded']).'</content:encoded>';
        }

        if (isset($episode['imageUrl']) && $episode['imageUrl'] !== '') {
            $lines[] = '<itunes:image href="'.self::escapeXml($episode['imageUrl']).'"/>';
        }

        if (isset($episode['durationSeconds'])) {
            $lines[] = '<itunes:duration>'.self::escapeXml(self::formatItunesDuration($episode['durationSeconds'])).'</itunes:duration>';
        }

        if (isset($episode['episodeNumber'])) {
            $lines[] = '<itunes:episode>'.$episode['episodeNumber'].'</itunes:episode>';
        }

        if (isset($episode['seasonNumber'])) {
            $lines[] = '<itunes:season>'.$episode['seasonNumber'].'</itunes:season>';
        }

        $episodeType = $episode['episodeType'] ?? 'full';
        $lines[] = '<itunes:episodeType>'.self::escapeXml($episodeType).'</itunes:episodeType>';

        if (array_key_exists('explicit', $episode)) {
            $lines[] = '<itunes:explicit>'.($episode['explicit'] ? 'true' : 'false').'</itunes:explicit>';
        }

        $enclosure = $episode['enclosure'];
        $length = max(0, (int) floor((float) $enclosure['length']));
        $lines[] = '<enclosure url="'.self::escapeXml($enclosure['url']).'" length="'.$length.'" type="'.self::escapeXml($enclosure['type']).'"/>';

        if ($includePodcastNs && isset($episode['transcripts'])) {
            foreach ($episode['transcripts'] as $transcript) {
                $lines[] = self::renderTranscript($transcript);
            }
        }

        $lines[] = '</item>';

        return $lines;
    }

    /** @param PodcastTranscript $transcript */
    private static function renderTranscript(array $transcript): string
    {
        $attrs = [
            'url="'.self::escapeXml($transcript['url']).'"',
            'type="'.self::escapeXml($transcript['type']).'"',
        ];
        if (isset($transcript['language']) && $transcript['language'] !== '') {
            $attrs[] = 'language="'.self::escapeXml($transcript['language']).'"';
        }
        if (isset($transcript['rel']) && $transcript['rel'] !== '') {
            $attrs[] = 'rel="'.self::escapeXml($transcript['rel']).'"';
        }

        return '<podcast:transcript '.implode(' ', $attrs).'/>';
    }
}
