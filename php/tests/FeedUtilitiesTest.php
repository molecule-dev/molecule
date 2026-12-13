<?php

declare(strict_types=1);

namespace Molecule\Tests;

use DateTimeImmutable;
use Molecule\Utilities\FeedParseError;
use Molecule\Utilities\FeedPodcast;
use Molecule\Utilities\FeedRss;
use Molecule\Utilities\FeedRssParser;
use Molecule\Utilities\FeedSerializeError;
use PHPUnit\Framework\TestCase;
use RangeException;
use RuntimeException;
use Symfony\Component\Process\Process;

final class FeedUtilitiesTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(string $kind): array
    {
        $node = new Process(['node', __DIR__.'/published/feed-utilities.mjs', $kind]);
        $node->setTimeout(60);

        /** @var array<string,mixed> $decoded */
        $decoded = json_decode($node->mustRun()->getOutput(), true, 512, JSON_THROW_ON_ERROR);

        return $decoded;
    }

    public function test_feed_podcast(): void
    {
        $ref = $this->reference('feed-podcast');

        $podcast = [
            'title' => 'Dev & Craft <Show>',
            'link' => 'https://example.com/show?a=1&b=2',
            'description' => 'Deep dives into <b>APIs</b> & tooling ]]> safe.',
            'language' => 'en-us',
            'copyright' => '© 2026 Molecule Dev, Inc.',
            'author' => 'Jane "Host" Smith',
            'imageUrl' => 'https://example.com/cover.jpg?size=1400&fmt=jpg',
            'categories' => [
                ['text' => 'Technology', 'subText' => 'Tech News'],
                ['text' => 'Business'],
            ],
            'explicit' => true,
            'type' => 'serial',
            'owner' => ['name' => "Jane O'Connor", 'email' => 'jane@example.com'],
            'feedUrl' => 'https://example.com/podcasts/1/feed.xml',
            'lastBuildDate' => '2026-05-01T12:00:00Z',
            'episodes' => [
                [
                    'guid' => 'ep-001',
                    'title' => 'Episode 1: Pilot & Launch',
                    'link' => 'https://example.com/ep/1',
                    'description' => 'Welcome! <script>alert(1)</script> ]]> end',
                    'contentEncoded' => '<p>Full <strong>notes</strong> ]]> here</p>',
                    'author' => 'Jane Smith',
                    'imageUrl' => 'https://example.com/ep1.jpg',
                    'publishedAt' => '2026-05-01T08:30:00Z',
                    'durationSeconds' => 3725.9,
                    'episodeNumber' => 1,
                    'seasonNumber' => 2,
                    'episodeType' => 'trailer',
                    'explicit' => false,
                    'enclosure' => [
                        'url' => 'https://cdn.example.com/ep-001.mp3?token=a&b=1',
                        'length' => 12345678.7,
                        'type' => 'audio/mpeg',
                    ],
                    'transcripts' => [
                        [
                            'url' => 'https://cdn.example.com/ep-001.vtt',
                            'type' => 'text/vtt',
                            'language' => 'en-US',
                            'rel' => 'captions',
                        ],
                    ],
                ],
                [
                    'guid' => 'ep-002',
                    'title' => 'Episode 2',
                    'durationSeconds' => 185,
                    'enclosure' => [
                        'url' => 'https://cdn.example.com/ep-002.mp3',
                        'length' => -10,
                        'type' => 'audio/mpeg',
                    ],
                ],
            ],
        ];

        $buildDate = new DateTimeImmutable('2026-05-02T00:00:00Z');
        $xmlFull = FeedPodcast::serializePodcastRss($podcast, ['buildDate' => $buildDate]);
        $xmlItunesOnly = FeedPodcast::serializePodcastRss($podcast, [
            'includePodcastNamespace' => false,
            'buildDate' => $buildDate,
        ]);

        $handler = FeedPodcast::createPodcastFeedHandler([
            'load' => static fn (string $id): ?array => $id === 'show-1' ? $podcast : null,
            'serializerOptions' => ['buildDate' => $buildDate],
        ]);
        $okResp = $handler(['params' => ['id' => 'show-1']]);
        $missingResp = $handler(['params' => ['id' => 'missing']]);

        $errs = [];
        try {
            FeedPodcast::formatItunesDuration(-1);
        } catch (RangeException $e) {
            $errs['negDuration'] = $e->getMessage();
        }
        try {
            FeedPodcast::formatItunesDuration(NAN);
        } catch (RangeException $e) {
            $errs['nanDuration'] = $e->getMessage();
        }
        try {
            FeedPodcast::formatRfc822('not-a-date');
        } catch (RangeException $e) {
            $errs['badDate'] = $e->getMessage();
        }

        self::assertSame($ref['escaped'], FeedPodcast::escapeXml('a & <b> "c" \'d\''));
        self::assertSame($ref['escapedNull'], FeedPodcast::escapeXml(null));
        self::assertSame($ref['cdata'], FeedPodcast::wrapCdata('hello ]]> world'));
        self::assertSame($ref['cdataNull'], FeedPodcast::wrapCdata(null));
        self::assertSame($ref['durations'], [
            FeedPodcast::formatItunesDuration(0),
            FeedPodcast::formatItunesDuration(65.9),
            FeedPodcast::formatItunesDuration(3661),
        ]);
        self::assertSame($ref['rfc822'], FeedPodcast::formatRfc822('2026-05-01T12:34:56Z'));
        self::assertSame($ref['xmlFull'], $xmlFull);
        self::assertSame($ref['xmlItunesOnly'], $xmlItunesOnly);
        self::assertSame($ref['okResp'], $okResp);
        self::assertSame($ref['missingResp'], $missingResp);
        self::assertSame($ref['errs'], $errs);
    }

    public function test_feed_rss(): void
    {
        $ref = $this->reference('feed-rss');

        $feed = [
            'title' => 'Tech & Notes',
            'link' => 'https://example.com',
            'description' => 'Articles on systems & <APIs>',
            'feedUrl' => 'https://example.com/feed.xml',
            'language' => 'en-US',
            'updatedAt' => '2026-04-28T15:00:00.000Z',
            'authors' => [['name' => 'Alice', 'email' => 'alice@example.com', 'url' => 'https://example.com/alice', 'avatarUrl' => 'https://example.com/a.png']],
            'copyright' => '2026 Example Corp',
            'imageUrl' => 'https://example.com/logo.png',
            'categories' => ['Tech', 'News'],
            'itunes' => [
                'author' => 'Alice',
                'summary' => 'Podcast summary ]]> safe',
                'explicit' => false,
                'imageUrl' => 'https://example.com/podcast.jpg',
                'type' => 'episodic',
                'owner' => ['name' => 'Alice', 'email' => 'alice@example.com'],
                'categories' => ['Technology'],
            ],
            'items' => [
                [
                    'id' => 'https://example.com/posts/1',
                    'title' => 'First <Post>',
                    'link' => 'https://example.com/posts/1?x=1&y=2',
                    'summary' => '<p>Short summary ]]> here</p>',
                    'content' => '<p>Full <b>HTML</b></p>',
                    'contentIsHtml' => true,
                    'authors' => [['name' => 'Alice', 'email' => 'alice@example.com']],
                    'publishedAt' => '2026-04-28T10:00:00.000Z',
                    'updatedAt' => '2026-04-28T12:00:00.000Z',
                    'categories' => ['Release', 'PHP'],
                    'enclosures' => [
                        [
                            'url' => 'https://cdn.example.com/a.mp3',
                            'type' => 'audio/mpeg',
                            'length' => 4096,
                            'title' => 'Episode audio',
                            'durationSeconds' => 95,
                        ],
                    ],
                    'itunes' => [
                        'author' => 'Alice',
                        'durationSeconds' => 3665,
                        'explicit' => true,
                        'imageUrl' => 'https://example.com/ep1.jpg',
                        'episode' => 1,
                        'season' => 1,
                        'summary' => 'Episode 1 summary',
                    ],
                ],
                [
                    'id' => 'urn:post:2',
                    'title' => 'Second Post',
                    'link' => 'javascript:alert(1)',
                    'content' => 'Plain text & <escaped>',
                    'contentIsHtml' => false,
                    'authors' => [['name' => 'Bob']],
                    'publishedAt' => '2026-04-27T09:00:00.000Z',
                ],
            ],
        ];

        $loadCalls = 0;
        $handler = FeedRss::createFeedHandler([
            'loadFeed' => static function () use (&$loadCalls, $feed): array {
                $loadCalls++;

                return $feed;
            },
            'cacheTtlMs' => 60000,
            'extensions' => ['xml' => 'rss-2.0'],
        ]);
        $hRss1 = $handler(['extension' => 'rss']);
        $hRss2 = $handler(['extension' => 'xml']);
        $hNotModified = $handler(['extension' => 'rss', 'ifNoneMatch' => $hRss1['headers']['ETag']]);
        $h404 = $handler(['extension' => 'nope']);
        $hJson = $handler(['extension' => 'json']);

        $errorsCaptured = [];
        $failingHandler = FeedRss::createFeedHandler([
            'loadFeed' => static function (): array {
                throw new RuntimeException('db down');
            },
            'onError' => static function (\Throwable $e) use (&$errorsCaptured): void {
                $errorsCaptured[] = $e->getMessage();
            },
        ]);
        $h503 = $failingHandler(['extension' => 'rss']);

        $shapeErrs = [];
        $tryShape = static function (string $k, callable $fn) use (&$shapeErrs): void {
            try {
                $fn();
            } catch (FeedSerializeError $e) {
                $shapeErrs[$k] = ['name' => 'FeedSerializeError', 'message' => $e->getMessage(), 'format' => $e->format];
            }
        };
        $tryShape('missingTitle', static fn () => FeedRss::assertFeedShape(['link' => 'https://a.com', 'description' => 'd', 'items' => []], 'rss-2.0'));
        $tryShape('missingDescRss', static fn () => FeedRss::assertFeedShape(['title' => 'T', 'link' => 'https://a.com', 'items' => []], 'rss-2.0'));
        $tryShape('missingItemId', static fn () => FeedRss::assertFeedShape(['title' => 'T', 'link' => 'https://a.com', 'description' => 'd', 'items' => [['id' => '', 'title' => 'x']]], 'atom-1.0'));

        self::assertSame($ref['contentTypes'], FeedRss::FEED_CONTENT_TYPES);
        self::assertSame($ref['escapeXml'], FeedRss::escapeXml("a\x00\x07\t\n<>&\"'"));
        self::assertSame($ref['escapeAttr'], FeedRss::escapeAttr('x="1"'));
        self::assertSame($ref['wrapCdata'], FeedRss::wrapCdata("hi\x01]]>there"));
        self::assertSame($ref['urls'], [
            FeedRss::escapeUrl('https://example.com/?a=1&b=2'),
            FeedRss::escapeUrl('javascript:alert(1)'),
            FeedRss::escapeUrl('data:text/html,hi'),
            FeedRss::escapeUrl('/relative/path?x=1'),
            FeedRss::escapeUrl('mailto:a@b.com'),
        ]);
        self::assertSame($ref['toIso'], [FeedRss::toIso('2026-04-28T15:00:00Z'), FeedRss::toIso('bad')]);
        self::assertSame($ref['toRfc822'], [FeedRss::toRfc822('2026-04-28T15:00:00Z'), FeedRss::toRfc822('bad')]);
        self::assertSame($ref['toHhMmSs'], [FeedRss::toHhMmSs(0), FeedRss::toHhMmSs(3665.8), FeedRss::toHhMmSs(-5)]);
        self::assertSame($ref['indent'], FeedRss::indent("a\n\nb", 2));
        self::assertSame($ref['looksHttp'], [FeedRss::looksLikeHttpUrl('https://a.com'), FeedRss::looksLikeHttpUrl('urn:uuid:1')]);
        self::assertSame($ref['rssPretty'], FeedRss::serializeRss2($feed));
        self::assertSame($ref['rssCompact'], FeedRss::serializeRss2($feed, ['pretty' => false]));
        self::assertSame($ref['atomPretty'], FeedRss::serializeAtom1($feed));
        self::assertSame($ref['atomCompact'], FeedRss::serializeAtom1($feed, ['pretty' => false]));
        self::assertSame($ref['jsonCompact'], FeedRss::serializeJsonFeed($feed));
        self::assertSame($ref['jsonPretty'], FeedRss::serializeJsonFeed($feed, ['pretty' => true]));
        self::assertSame($ref['dispatchAtom'], FeedRss::serializeFeed($feed, 'atom-1.0'));
        self::assertSame($ref['loadCalls'], $loadCalls);
        self::assertSame($ref['hRss1'], $hRss1);
        self::assertSame($ref['hRss2'], $hRss2);
        self::assertSame($ref['hNotModified'], $hNotModified);
        self::assertSame($ref['h404'], $h404);
        self::assertSame($ref['hJson'], $hJson);
        self::assertSame($ref['h503'], $h503);
        self::assertSame($ref['errorsCaptured'], $errorsCaptured);
        self::assertSame($ref['shapeErrs'], $shapeErrs);
    }

    public function test_feed_rss_parser(): void
    {
        $ref = $this->reference('feed-rss-parser');

        $rssDoc = <<<'XML'
<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>Podcast Feed</title>
    <link>https://example.com</link>
    <description>Show description</description>
    <language>en-us</language>
    <lastBuildDate>Fri, 01 May 2026 12:00:00 GMT</lastBuildDate>
    <atom:link href="https://example.com/feed.xml" rel="self"/>
    <itunes:author>Host Name</itunes:author>
    <itunes:image href="https://example.com/cover.png"/>
    <item>
      <title>Episode One</title>
      <link>https://example.com/ep1</link>
      <guid isPermaLink="false">ep-1</guid>
      <pubDate>Thu, 30 Apr 2026 10:00:00 GMT</pubDate>
      <dc:creator>Alice</dc:creator>
      <description><![CDATA[<p onclick="evil()">Intro</p><script>alert(1)</script><a href="javascript:evil()">bad</a>]]></description>
      <content:encoded><![CDATA[<style>body{}</style><p>Body</p>]]></content:encoded>
      <category>Tech</category>
      <itunes:category text="News"/>
      <itunes:duration>01:02:03</itunes:duration>
      <enclosure url="https://cdn.example.com/ep1.mp3" length="98765" type="audio/mpeg"/>
    </item>
    <item>
      <title>Hash Id Item</title>
      <pubDate>Wed, 29 Apr 2026 08:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>
XML;

        $atomDoc = <<<'XML'
<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en">
  <id>https://example.com/atom.xml</id>
  <title>Releases</title>
  <subtitle>Latest releases</subtitle>
  <updated>2026-05-01T10:00:00Z</updated>
  <link rel="alternate" href="https://example.com"/>
  <link rel="self" href="https://example.com/atom.xml"/>
  <author><name>Maintainer</name></author>
  <rights>MIT</rights>
  <logo>https://example.com/logo.png</logo>
  <entry>
    <id>tag:example.com,2026:v1</id>
    <title>v1.0.0</title>
    <link rel="alternate" href="https://example.com/releases/v1"/>
    <link rel="enclosure" href="https://example.com/v1.tgz" type="application/gzip" length="512" title="tarball"/>
    <published>2026-05-01T09:00:00Z</published>
    <updated>2026-05-01T10:00:00Z</updated>
    <author><name>Dev</name></author>
    <category term="release"/>
    <summary>Summary text</summary>
    <content type="html"><![CDATA[<p>Notes</p><script>bad()</script>]]></content>
  </entry>
</feed>
XML;

        $rdfDoc = <<<'XML'
<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel rdf:about="https://example.com/">
    <title>RDF Feed</title>
    <link>https://example.com/</link>
    <description>Classic RDF</description>
    <dc:language>en</dc:language>
    <dc:date>2026-05-01T00:00:00Z</dc:date>
    <dc:creator>Editor</dc:creator>
    <dc:rights>CC-BY</dc:rights>
  </channel>
  <item rdf:about="https://example.com/1">
    <title>RDF Entry</title>
    <link>https://example.com/1</link>
    <description>Summary</description>
    <dc:creator>Writer</dc:creator>
    <dc:date>2026-05-01T01:00:00Z</dc:date>
    <dc:subject>Science</dc:subject>
  </item>
</rdf:RDF>
XML;

        $jsonDoc = json_encode([
            'version' => 'https://jsonfeed.org/version/1.1',
            'title' => 'JSON Blog',
            'home_page_url' => 'https://example.com',
            'feed_url' => 'https://example.com/feed.json',
            'description' => 'JSON Feed',
            'language' => 'en',
            'authors' => [['name' => 'Sam']],
            'icon' => 'https://example.com/icon.png',
            'items' => [
                [
                    'id' => 'j-1',
                    'title' => 'JSON Item',
                    'url' => 'https://example.com/j-1',
                    'summary' => 'Short',
                    'content_html' => '<p onmouseover="x()">Hi</p><a href="javascript:void(0)">Link</a>',
                    'date_published' => '2026-05-01T12:00:00Z',
                    'date_modified' => '2026-05-01T13:00:00Z',
                    'authors' => [['name' => 'Sam']],
                    'tags' => ['json', 'feed'],
                    'attachments' => [
                        [
                            'url' => 'https://cdn.example.com/f.mp3',
                            'mime_type' => 'audio/mpeg',
                            'size_in_bytes' => 2048,
                            'title' => 'Audio',
                            'duration_in_seconds' => 120,
                        ],
                    ],
                ],
            ],
        ], JSON_THROW_ON_ERROR);

        $errs = [];
        $tryErr = static function (string $k, callable $fn) use (&$errs): void {
            try {
                $fn();
            } catch (FeedParseError $e) {
                $errs[$k] = ['isFeedParseError' => true, 'message' => $e->getMessage(), 'format' => $e->format];
            }
        };
        $tryErr('empty', static fn () => FeedRssParser::parseFeed('   '));
        $tryErr('unknown', static fn () => FeedRssParser::parseFeed('hello plain text'));
        $tryErr('badJson', static fn () => FeedRssParser::parseFeed('{not json', ['format' => 'json-feed']));

        self::assertSame($ref['detected'], [
            FeedRssParser::detectFeedFormat($rssDoc),
            FeedRssParser::detectFeedFormat($atomDoc, 'application/atom+xml'),
            FeedRssParser::detectFeedFormat($rdfDoc),
            FeedRssParser::detectFeedFormat($jsonDoc, 'application/feed+json'),
            FeedRssParser::detectFeedFormat('plain'),
        ]);
        self::assertSame(
            $ref['sanitized'],
            FeedRssParser::sanitizeHtml('<p onclick="a()" onerror=bad>ok</p><script>x</script><style>y</style><a href="javascript:alert(1)">z</a>')
        );
        self::assertEquals($ref['parsedRss'], FeedRssParser::parseFeed($rssDoc));
        self::assertEquals($ref['parsedRssUnsanitized'], FeedRssParser::parseFeed($rssDoc, ['sanitizeHtml' => false]));
        self::assertEquals($ref['parsedAtom'], FeedRssParser::parseFeed($atomDoc));
        self::assertEquals($ref['parsedRdf'], FeedRssParser::parseFeed($rdfDoc));
        self::assertEquals($ref['parsedJson'], FeedRssParser::parseFeed($jsonDoc));

        self::assertSame($ref['errs']['empty'], $errs['empty']);
        self::assertSame($ref['errs']['unknown'], $errs['unknown']);
        self::assertArrayHasKey('badJson', $errs);
        self::assertSame('json-feed', $errs['badJson']['format']);
        self::assertStringStartsWith('Invalid JSON Feed body:', $errs['badJson']['message']);
    }
}
