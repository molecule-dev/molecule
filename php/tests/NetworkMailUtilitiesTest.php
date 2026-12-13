<?php

declare(strict_types=1);

namespace Molecule\Tests;

use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Utilities\ImapClient;
use Molecule\Utilities\ImapDriver;
use Molecule\Utilities\ImapDriverException;
use Molecule\Utilities\ImapError;
use Molecule\Utilities\LinkPreview;
use Molecule\Utilities\LinkPreviewError;
use Molecule\Utilities\OEmbed;
use Molecule\Utilities\OEmbedError;
use Molecule\Utilities\ProxyAgent;
use Molecule\Utilities\SmtpClient;
use Molecule\Utilities\SmtpError;
use Molecule\Utilities\SmtpTransport;
use Molecule\Utilities\SmtpTransportException;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\RequestInterface;
use RuntimeException;
use Symfony\Component\Process\Process;
use Throwable;

final class NetworkMailUtilitiesTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(string $kind): array
    {
        $node = new Process(['node', __DIR__.'/published/network-mail-utilities.mjs', $kind]);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    /**
     * @param  callable():mixed  $fn
     * @return array{code:?string,responseCode:?int,message:string}|null
     */
    private static function captureErr(callable $fn): ?array
    {
        try {
            $fn();

            return null;
        } catch (SmtpError $e) {
            return ['code' => $e->errorCode, 'responseCode' => $e->responseCode, 'message' => $e->getMessage()];
        } catch (ImapError|LinkPreviewError|OEmbedError $e) {
            return ['code' => $e->errorCode, 'responseCode' => null, 'message' => $e->getMessage()];
        } catch (Throwable $e) {
            return ['code' => null, 'responseCode' => null, 'message' => $e->getMessage()];
        }
    }

    private static function isoDate(DateTimeInterface $date): string
    {
        return DateTimeImmutable::createFromInterface($date)
            ->setTimezone(new DateTimeZone('UTC'))
            ->format('Y-m-d\TH:i:s.v\Z');
    }

    /**
     * Spin up a tiny ephemeral 127.0.0.1:0 PHP TCP server process for real socket tests.
     *
     * @return array{0:Process,1:int}
     */
    private static function startLocalTcpServer(string $script): array
    {
        $process = new Process([PHP_BINARY, '-r', $script]);
        $process->start();

        $deadline = microtime(true) + 5.0;
        $port = 0;
        while (microtime(true) < $deadline) {
            $out = trim($process->getOutput());
            if ($out !== '' && ctype_digit(explode("\n", $out)[0])) {
                $port = (int) explode("\n", $out)[0];
                break;
            }
            if (! $process->isRunning()) {
                throw new RuntimeException('Local test server failed to start: '.$process->getErrorOutput());
            }
            usleep(10_000);
        }

        if ($port <= 0) {
            $process->stop();
            throw new RuntimeException('Timed out waiting for local test server port');
        }

        return [$process, $port];
    }

    public function test_imap(): void
    {
        $ref = $this->reference('imap');

        $rawHeaders = "From: Alice <alice@example.com>\r\n"
            ."Subject: Folded\r\n"
            ."  subject\r\n"
            ."\tline\r\n"
            ."Received: hop-1\r\n"
            ."Received: hop-2\r\n"
            ."X-Custom: val:with:colons\r\n"
            ."BadLineWithoutColon\r\n";

        $bodyStructure = [
            'childNodes' => [
                [
                    'childNodes' => [
                        ['part' => '1.1', 'type' => 'TEXT/PLAIN', 'size' => 12],
                        ['part' => '1.2', 'type' => 'text/html', 'size' => 28],
                    ],
                ],
                [
                    'part' => '2',
                    'type' => 'image/png',
                    'id' => '<logo@example.com>',
                    'disposition' => 'inline',
                    'size' => 4,
                ],
                [
                    'part' => '3',
                    'type' => 'application/pdf',
                    'disposition' => 'ATTACHMENT',
                    'dispositionParameters' => ['filename' => 'report.pdf'],
                    'size' => 9,
                ],
                [
                    'part' => '4',
                    'type' => 'text/plain',
                    'parameters' => ['name' => 'notes.txt'],
                    'size' => 5,
                ],
            ],
        ];

        $flattened = ImapClient::flattenBodyStructure($bodyStructure);
        $env = ImapClient::normalizeEnvelope([
            'from' => [['name' => 'Alice', 'address' => 'alice@example.com']],
            'to' => [['address' => 'bob@example.com']],
            'cc' => [['address' => 'carol@example.com']],
            'subject' => ' Test ',
            'date' => '2026-05-01T12:30:00Z',
        ]);

        $pure = [
            'headers' => ImapClient::parseHeaders($rawHeaders),
            'emptyHeaders' => ImapClient::parseHeaders(null),
            'flattened' => $flattened,
            'classified' => array_map(ImapClient::classifyTextPart(...), $flattened),
            'attFlags' => array_map(ImapClient::isAttachmentPart(...), $flattened),
            'hasAttachmentsTrue' => ImapClient::detectHasAttachments($bodyStructure),
            'hasAttachmentsInlineOnly' => ImapClient::detectHasAttachments([
                'part' => '1',
                'type' => 'image/png',
                'disposition' => 'inline',
                'dispositionParameters' => ['filename' => 'inline.png'],
            ]),
            'addresses' => ImapClient::normalizeAddresses([
                ['name' => 'Alice', 'address' => 'alice@example.com'],
                ['address' => 'bob@example.com'],
                ['name' => 'NoAddr'],
            ]),
            'dates' => [
                'iso' => self::isoDate(ImapClient::normalizeDate('2026-05-01T12:30:00Z')),
                'invalid' => self::isoDate(ImapClient::normalizeDate('not-a-date')),
                'missing' => self::isoDate(ImapClient::normalizeDate(null)),
            ],
            'flags' => ImapClient::normalizeFlags(['\\Seen', '\\Flagged']),
            'folders' => [
                ImapClient::normalizeFolder(['path' => 'INBOX', 'delimiter' => '/', 'subscribed' => true]),
                ImapClient::normalizeFolder(['path' => '[Gmail].Sent Mail', 'delimiter' => '.', 'specialUse' => '\\Sent']),
                ImapClient::normalizeFolder(['path' => 'Archive/2026', 'name' => 'Year 2026', 'delimiter' => '/']),
            ],
            'subjects' => [ImapClient::normalizeSubject('  Hello World  '), ImapClient::normalizeSubject(null)],
            'envelope' => [
                'from' => $env['from'],
                'to' => $env['to'],
                'cc' => $env['cc'],
                'subject' => $env['subject'],
                'date' => self::isoDate($env['date']),
            ],
        ];
        self::assertSame($ref['pure'], $pure);

        // Auth & connection failure mapping
        $failingDriver = static fn (Throwable $err): ImapDriver => new class($err) implements ImapDriver
        {
            public function __construct(private readonly Throwable $err) {}

            public function connect(): void
            {
                throw $this->err;
            }

            public function logout(): void {}

            public function close(): void {}

            public function list(): array
            {
                return [];
            }

            public function mailboxOpen(string $path): void {}

            public function search(array $query, array $options = []): array
            {
                return [];
            }

            public function fetchOne(string $seq, array $query, array $options = []): array|false
            {
                return false;
            }

            public function fetchAll(array|string $range, array $query, array $options = []): array
            {
                return [];
            }

            public function messageFlagsAdd(array $range, array $flags, array $options = []): bool
            {
                return true;
            }

            public function messageFlagsRemove(array $range, array $flags, array $options = []): bool
            {
                return true;
            }

            public function messageMove(array $range, string $destination, array $options = []): void {}

            public function messageDelete(array $range, array $options = []): bool
            {
                return true;
            }

            public function downloadMany(int $range, array $parts, array $options = []): array
            {
                return [];
            }
        };

        $authErr = self::captureErr(static fn () => ImapClient::connect(
            ['host' => 'imap.example.com', 'port' => 993, 'secure' => true, 'auth' => ['user' => 'u', 'pass' => 'bad']],
            static fn (): ImapDriver => $failingDriver(new ImapDriverException('Invalid credentials', authenticationFailed: true)),
        ));
        self::assertNotNull($authErr);
        self::assertSame($ref['authErr']['code'], $authErr['code']);

        $connErr = self::captureErr(static fn () => ImapClient::connect(
            ['host' => 'imap.example.com', 'port' => 993, 'auth' => ['user' => 'u', 'accessToken' => 'tok']],
            static fn (): ImapDriver => $failingDriver(new ImapDriverException('ECONNREFUSED')),
        ));
        self::assertNotNull($connErr);
        self::assertSame($ref['connErr']['code'], $connErr['code']);
        self::assertSame($ref['connErr']['message'], $connErr['message']);

        // Full mock driver workflow
        $calls = [];
        $closeCalled = 0;
        $mockDriver = new class($calls, $closeCalled, $bodyStructure, $rawHeaders) implements ImapDriver
        {
            /**
             * @param  list<mixed>  $calls
             * @param  array<string,mixed>  $bodyStructure
             */
            public function __construct(
                private array &$calls,
                private int &$closeCalled,
                private readonly array $bodyStructure,
                private readonly string $rawHeaders,
            ) {}

            public function connect(): void
            {
                $this->calls[] = ['connect'];
            }

            public function logout(): void
            {
                $this->calls[] = ['logout'];
                throw new RuntimeException('socket already closing');
            }

            public function close(): void
            {
                $this->closeCalled++;
                $this->calls[] = ['close'];
            }

            public function list(): array
            {
                return [
                    ['path' => 'INBOX', 'delimiter' => '/', 'subscribed' => true],
                    ['path' => 'Archive', 'delimiter' => '/', 'specialUse' => '\\Archive', 'subscribed' => true],
                ];
            }

            public function mailboxOpen(string $path): void
            {
                $this->calls[] = ['mailboxOpen', $path];
                if ($path === 'Missing') {
                    throw new ImapDriverException('Mailbox does not exist', serverResponseCode: 'NONEXISTENT');
                }
            }

            public function search(array $query, array $options = []): array
            {
                $this->calls[] = ['search', $query['text'] ?? null, isset($query['since']), (bool) ($options['uid'] ?? false)];

                return [105, 101, 103, 102, 104];
            }

            public function fetchAll(array|string $range, array $query, array $options = []): array
            {
                $uids = is_array($range) ? $range : [(int) $range];
                $this->calls[] = ['fetchAll', $uids];

                $out = [];
                foreach ($uids as $uid) {
                    $out[] = [
                        'uid' => $uid,
                        'envelope' => [
                            'from' => [['name' => 'Sender', 'address' => "s{$uid}@example.com"]],
                            'to' => [['address' => 'me@example.com']],
                            'subject' => "Msg {$uid}",
                            'date' => '2026-05-02T10:00:00Z',
                        ],
                        'flags' => $uid % 2 === 0 ? ['\\Seen'] : [],
                        'bodyStructure' => $uid === 104 ? $this->bodyStructure : ['part' => '1', 'type' => 'text/plain', 'size' => 10],
                    ];
                }

                return $out;
            }

            public function fetchOne(string $seq, array $query, array $options = []): array|false
            {
                if ($seq === '999') {
                    return false;
                }

                return [
                    'uid' => (int) $seq,
                    'envelope' => [
                        'from' => [['name' => 'Alice', 'address' => 'alice@example.com']],
                        'to' => [['address' => 'me@example.com']],
                        'cc' => [],
                        'subject' => 'Full Message',
                        'date' => '2026-05-02T10:00:00Z',
                    ],
                    'bodyStructure' => $this->bodyStructure,
                    'headers' => $this->rawHeaders,
                ];
            }

            public function downloadMany(int $range, array $parts, array $options = []): array
            {
                $this->calls[] = ['downloadMany', $range, $parts];

                return [
                    '1.1' => ['meta' => ['charset' => 'iso-8859-1'], 'content' => "\x63\x61\x66\xe9"],
                    '1.2' => ['meta' => ['charset' => 'utf-8'], 'content' => '<p>Hello</p>'],
                    '2' => ['meta' => ['contentType' => 'image/png'], 'content' => "\x01\x02\x03\x04"],
                    '3' => ['meta' => ['filename' => 'report.pdf', 'contentType' => 'application/pdf'], 'content' => 'PDF-BYTES'],
                    '4' => ['meta' => ['contentType' => 'text/plain'], 'content' => 'notes'],
                ];
            }

            public function messageFlagsAdd(array $range, array $flags, array $options = []): bool
            {
                $this->calls[] = ['flagsAdd', $range, $flags];

                return true;
            }

            public function messageFlagsRemove(array $range, array $flags, array $options = []): bool
            {
                $this->calls[] = ['flagsRemove', $range, $flags];

                return true;
            }

            public function messageMove(array $range, string $destination, array $options = []): void
            {
                $this->calls[] = ['move', $range, $destination];
                if ($destination === 'Ghost') {
                    throw new ImapDriverException('No such mailbox');
                }
            }

            public function messageDelete(array $range, array $options = []): bool
            {
                $this->calls[] = ['delete', $range];

                return true;
            }
        };

        $client = ImapClient::connect(
            ['host' => 'imap.example.com', 'port' => 993, 'secure' => true, 'auth' => ['user' => 'me@example.com', 'pass' => 'pw']],
            static fn (): ImapDriver => $mockDriver,
        );
        self::assertSame($ref['folders'], $client->listFolders());

        $noFolderErr = self::captureErr(static fn () => $client->fetchMessage(104));
        self::assertNotNull($noFolderErr);
        self::assertSame($ref['noFolderErr']['code'], $noFolderErr['code']);
        self::assertSame($ref['noFolderErr']['message'], $noFolderErr['message']);

        $missingFolderErr = self::captureErr(static fn () => $client->selectFolder('Missing'));
        self::assertNotNull($missingFolderErr);
        self::assertSame($ref['missingFolderErr']['code'], $missingFolderErr['code']);
        self::assertSame($ref['missingFolderErr']['message'], $missingFolderErr['message']);

        $listed = array_map(
            static fn (array $m): array => array_merge($m, ['date' => self::isoDate($m['date'])]),
            $client->listMessages([
                'folder' => 'INBOX',
                'limit' => 2,
                'offset' => 1,
                'since' => new DateTimeImmutable('2026-05-01T00:00:00Z'),
                'search' => 'Msg',
            ]),
        );
        self::assertSame($ref['listed'], $listed);

        $full = $client->fetchMessage(104);
        $fullNormalized = array_merge($full, [
            'date' => self::isoDate($full['date']),
            'attachments' => array_map(
                static fn (array $a): array => array_merge($a, ['content' => base64_encode($a['content'])]),
                $full['attachments'],
            ),
        ]);
        self::assertSame($ref['full'], $fullNormalized);

        $notFoundMsgErr = self::captureErr(static fn () => $client->fetchMessage(999));
        self::assertNotNull($notFoundMsgErr);
        self::assertSame($ref['notFoundMsgErr']['code'], $notFoundMsgErr['code']);
        self::assertSame($ref['notFoundMsgErr']['message'], $notFoundMsgErr['message']);

        $client->markRead(104);
        $client->markUnread(104);
        $client->moveMessage(104, 'Archive');

        $moveMissingErr = self::captureErr(static fn () => $client->moveMessage(104, 'Ghost'));
        self::assertNotNull($moveMissingErr);
        self::assertSame($ref['moveMissingErr']['code'], $moveMissingErr['code']);
        self::assertSame($ref['moveMissingErr']['message'], $moveMissingErr['message']);

        $client->deleteMessage(104);
        $client->disconnect();
        $client->disconnect();

        $afterDisconnectErr = self::captureErr(static fn () => $client->listFolders());
        self::assertNotNull($afterDisconnectErr);
        self::assertSame($ref['afterDisconnectErr']['code'], $afterDisconnectErr['code']);
        self::assertSame($ref['afterDisconnectErr']['message'], $afterDisconnectErr['message']);

        self::assertSame($ref['calls'], $calls);
        self::assertSame($ref['closeCalled'], $closeCalled);
        self::assertSame($ref['errorClassCheck'], (new ImapError('protocol-error', 'x'))->errorCode);

        // Live ephemeral local TCP IMAP4rev1 smoke check exercising SocketImapDriver end-to-end
        $imapServerScript = <<<'PHP'
$srv = stream_socket_server('tcp://127.0.0.1:0', $e, $s);
$name = stream_socket_get_name($srv, false);
echo substr($name, strrpos($name, ':') + 1) . "\n";
flush();
$c = @stream_socket_accept($srv, 5);
if ($c) {
    fwrite($c, "* OK Mock IMAP ready\r\n");
    while (($line = fgets($c)) !== false) {
        $trim = trim($line);
        if ($trim === '') continue;
        $parts = explode(' ', $trim, 3);
        $tag = $parts[0];
        $cmd = strtoupper($parts[1] ?? '');
        if ($cmd === 'LOGIN') {
            fwrite($c, "{$tag} OK LOGIN completed\r\n");
        } elseif ($cmd === 'LIST') {
            fwrite($c, "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n");
            fwrite($c, "{$tag} OK LIST completed\r\n");
        } elseif ($cmd === 'SELECT') {
            fwrite($c, "* 1 EXISTS\r\n{$tag} OK SELECT completed\r\n");
        } elseif ($cmd === 'UID') {
            $rest = $parts[2] ?? '';
            if (stripos($rest, 'SEARCH') === 0) {
                fwrite($c, "* SEARCH 7\r\n{$tag} OK SEARCH completed\r\n");
            } elseif (stripos($rest, 'FETCH') === 0) {
                fwrite($c, "* 1 FETCH (UID 7 FLAGS (\\Seen) ENVELOPE (\"Fri, 01 May 2026 12:00:00 +0000\" \"Socket Hi\" ((\"Alice\" NIL \"alice\" \"example.com\")) NIL NIL ((\"Bob\" NIL \"bob\" \"example.com\")) NIL NIL NIL NIL) BODYSTRUCTURE (\"TEXT\" \"PLAIN\" (\"CHARSET\" \"UTF-8\") NIL NIL \"7BIT\" 5 1))\r\n");
                fwrite($c, "{$tag} OK FETCH completed\r\n");
            }
        } elseif ($cmd === 'LOGOUT') {
            fwrite($c, "* BYE\r\n{$tag} OK LOGOUT completed\r\n");
            break;
        } else {
            fwrite($c, "{$tag} OK\r\n");
        }
    }
    fclose($c);
}
fclose($srv);
PHP;

        [$proc, $port] = self::startLocalTcpServer($imapServerScript);
        try {
            $live = ImapClient::connect([
                'host' => '127.0.0.1',
                'port' => $port,
                'secure' => false,
                'auth' => ['user' => 'alice', 'pass' => 'secret'],
            ]);
            $liveFolders = $live->listFolders();
            self::assertCount(1, $liveFolders);
            self::assertSame('INBOX', $liveFolders[0]['path']);
            $liveMsgs = $live->listMessages(['folder' => 'INBOX']);
            self::assertCount(1, $liveMsgs);
            self::assertSame(7, $liveMsgs[0]['uid']);
            self::assertSame('Socket Hi', $liveMsgs[0]['subject']);
            $live->disconnect();
        } finally {
            $proc->stop();
        }
    }

    public function test_link_preview(): void
    {
        $ref = $this->reference('link-preview');

        $hosts = [
            'localhost',
            'sub.localhost',
            'printer.local',
            'api.internal',
            '127.0.0.1',
            '10.0.0.5',
            '172.16.0.1',
            '172.32.0.1',
            '192.168.1.10',
            '169.254.169.254',
            '100.64.0.1',
            '198.18.0.1',
            '224.0.0.1',
            '::1',
            'fe80::1',
            'fc00::1',
            '::ffff:127.0.0.1',
            '::ffff:7f00:1',
            '::ffff:93.184.216.34',
            '93.184.216.34',
            'example.com',
        ];
        $hostChecks = [];
        foreach ($hosts as $h) {
            $hostChecks[$h] = LinkPreview::isPrivateHost($h);
        }
        self::assertSame($ref['hostChecks'], $hostChecks);

        $dnsChecks = [
            'publicRecord' => LinkPreview::isHostBlocked('pub.example', static fn (): array => [
                ['address' => '93.184.216.34', 'family' => 4],
            ]),
            'privateRecord' => LinkPreview::isHostBlocked('rebind.example', static fn (): array => [
                ['address' => '10.0.0.1', 'family' => 4],
            ]),
            'mixedRecords' => LinkPreview::isHostBlocked('mixed.example', static fn (): array => [
                ['address' => '93.184.216.34', 'family' => 4],
                ['address' => '192.168.0.1', 'family' => 4],
            ]),
            'emptyRecords' => LinkPreview::isHostBlocked('empty.example', static fn (): array => []),
            'throwingLookup' => LinkPreview::isHostBlocked('err.example', static function (): array {
                throw new RuntimeException('NXDOMAIN');
            }),
        ];
        self::assertSame($ref['dnsChecks'], $dnsChecks);

        $ogHtml = <<<'HTML'
<!doctype html><html><head>
    <meta property="og:title" content="Rock &amp; Roll &quot;News&quot;" />
    <meta content="Story &amp; summary &#39;here&#39;" property="og:description" />
    <meta property="og:image" content="/img/hero.png" />
    <meta property="og:site_name" content="Daily Rock" />
    <meta property="og:type" content="article" />
    <link rel="alternate" type="application/json+oembed" href="/oembed?id=42&amp;fmt=json" />
  </head><body><h1>Ignored</h1></body></html>
HTML;

        $fallbackHtml = <<<'HTML'
<html><head>
    <title>Fallback Title</title>
    <meta name="description" content="Meta description" />
    <meta name="twitter:image:src" content="https://93.184.216.34/card.jpg" />
  </head><body></body></html>
HTML;

        self::assertSame($ref['parsedOg'], LinkPreview::parseHtml($ogHtml, 'https://93.184.216.34/posts/1'));
        self::assertSame($ref['parsedFallback'], LinkPreview::parseHtml($fallbackHtml, 'https://93.184.216.34/fallback'));
        self::assertSame($ref['resolvedUrls'], [
            'rel' => LinkPreview::resolveUrl('/a/b.png', 'https://93.184.216.34/dir/page'),
            'abs' => LinkPreview::resolveUrl('https://93.184.216.34/x.png', 'https://93.184.216.34/dir/page'),
            'empty' => LinkPreview::resolveUrl('', 'https://93.184.216.34/dir/page'),
        ]);

        // Guzzle MockHandler + Middleware::tap
        $capturedAgents = [];
        $fetchCount = 0;
        $mock = new MockHandler([
            new Response(302, ['Location' => '/posts/1'], ''),
            new Response(200, ['Content-Type' => 'text/html; charset=utf-8'], $ogHtml),
            new Response(302, ['Location' => 'http://127.0.0.1/admin'], ''),
            new Response(302, ['Location' => '/loop2'], ''),
            new Response(302, ['Location' => '/loop3'], ''),
            new Response(200, ['Content-Type' => 'application/pdf'], '%PDF-1.7'),
            new Response(404, ['Content-Type' => 'text/html'], 'Not Found'),
        ]);
        $stack = HandlerStack::create($mock);
        $stack->push(Middleware::tap(static function (RequestInterface $req) use (&$capturedAgents, &$fetchCount): void {
            $fetchCount++;
            $capturedAgents[] = $req->hasHeader('user-agent') ? $req->getHeaderLine('user-agent') : null;
        }));
        $lp = new LinkPreview(new Client(['handler' => $stack]));

        $cache = new class
        {
            /** @var array<string,mixed> */
            private array $items = [];

            public function get(string $key): mixed
            {
                return $this->items[$key] ?? null;
            }

            public function set(string $key, mixed $value, ?int $ttlMs = null): void
            {
                $this->items[$key] = $value;
            }
        };

        $fetched = $lp->getLinkPreview('https://93.184.216.34/start', [
            'userAgent' => 'TestBot/1.0',
            'cache' => $cache,
        ]);
        $cachedHit = $lp->getLinkPreview('https://93.184.216.34/start', [
            'userAgent' => 'TestBot/1.0',
            'cache' => $cache,
        ]);
        self::assertSame($ref['fetched'], $fetched);
        self::assertSame($ref['cachedHit'], $cachedHit);

        $errors = [
            'invalidUrl' => self::captureErr(static fn () => $lp->getLinkPreview('not a url')),
            'badProto' => self::captureErr(static fn () => $lp->getLinkPreview('ftp://93.184.216.34/x')),
            'privateIp' => self::captureErr(static fn () => $lp->getLinkPreview('http://127.0.0.1/secret')),
            'privateRedirect' => self::captureErr(static fn () => $lp->getLinkPreview('https://93.184.216.34/redir-private')),
            'tooManyRedirects' => self::captureErr(static fn () => $lp->getLinkPreview('https://93.184.216.34/loop1', ['maxRedirects' => 1])),
            'badContentType' => self::captureErr(static fn () => $lp->getLinkPreview('https://93.184.216.34/pdf')),
            'httpError' => self::captureErr(static fn () => $lp->getLinkPreview('https://93.184.216.34/missing')),
        ];
        self::assertSame($ref['errors'], $errors);
        self::assertSame($ref['fetchCount'], $fetchCount);
        self::assertSame($ref['capturedAgents'], $capturedAgents);
        self::assertSame($ref['errorClassCheck'], (new LinkPreviewError('invalid-url', 'x', 'u'))->errorCode);
    }

    public function test_oembed(): void
    {
        $ref = $this->reference('oembed');

        $providerMatches = [
            'builtinCount' => count(OEmbed::builtinProviders()),
            'youtube' => OEmbed::findProvider('https://www.youtube.com/watch?v=abc123')['name'] ?? null,
            'youtuBe' => OEmbed::findProvider('https://youtu.be/abc123')['name'] ?? null,
            'vimeo' => OEmbed::findProvider('https://vimeo.com/123456')['name'] ?? null,
            'x' => OEmbed::findProvider('https://x.com/alice/status/999')['name'] ?? null,
            'soundcloud' => OEmbed::findProvider('https://soundcloud.com/artist/track')['name'] ?? null,
            'spotify' => OEmbed::findProvider('https://open.spotify.com/track/xyz')['name'] ?? null,
            'codepen' => OEmbed::findProvider('https://codepen.io/alice/pen/abc')['name'] ?? null,
            'unknown' => OEmbed::findProvider('https://93.184.216.34/page')['name'] ?? null,
            'endpoint' => OEmbed::buildProviderEndpoint(
                ['name' => 'Custom', 'match' => '/.*/', 'endpoint' => 'https://93.184.216.34/oembed?format=json'],
                'https://93.184.216.34/v/1',
                640,
                360,
            ),
        ];
        self::assertSame($ref['providerMatches'], $providerMatches);

        self::assertSame($ref['discovery'], [
            'found' => OEmbed::discoverOembedUrl(
                '<html><head><link rel="alternate" type="application/json+oembed" href="/api/oembed?id=7&amp;fmt=json" /></head></html>',
                'https://93.184.216.34/post/7',
            ),
            'missing' => OEmbed::discoverOembedUrl('<html><head><title>Plain</title></head></html>', 'https://93.184.216.34/'),
        ]);

        self::assertSame(
            $ref['sanitized'],
            OEmbed::sanitizeHtml(
                '<iframe src="https://player.example/1" onload="evil()"></iframe>'
                .'<script>alert(1)</script><script src="x.js"/>'
                .'<a href="javascript:alert(1)" onclick=\'boom()\' onmouseover=bad>Link</a>'
                .'<img src=javascript:evil() />',
            ),
        );

        $fetchCalls = 0;
        $mock = new MockHandler([
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'type' => 'rich',
                'version' => '1.0',
                'title' => 'Provider Embed',
                'provider_name' => 'CustomBox',
                'html' => '<div onclick="bad()">Hi</div><script>x()</script>',
                'width' => '500',
                'height' => '300',
                'cache_age' => '300',
            ], JSON_THROW_ON_ERROR)),
            new Response(
                200,
                ['Content-Type' => 'text/html'],
                '<html><head><link rel="alternate" type="application/json+oembed" href="/oembed-discovered?id=1" /></head></html>',
            ),
            new Response(200, ['Content-Type' => 'application/json; charset=utf-8'], json_encode([
                'type' => 'photo',
                'version' => '1.0',
                'title' => 'Discovered Photo',
                'url' => 'https://93.184.216.34/p.jpg',
                'width' => 800,
                'height' => 600,
            ], JSON_THROW_ON_ERROR)),
            new Response(302, ['Location' => 'http://127.0.0.1/secret'], ''),
            new Response(200, ['Content-Type' => 'text/html'], '<html><head><title>None</title></head></html>'),
            new Response(
                200,
                ['Content-Type' => 'text/html'],
                '<html><head><link rel="alternate" type="application/json+oembed" href="/bad-json" /></head></html>',
            ),
            new Response(200, ['Content-Type' => 'application/json'], 'not-json'),
            new Response(
                200,
                ['Content-Type' => 'text/html'],
                '<html><head><link rel="alternate" type="application/json+oembed" href="/bad-type" /></head></html>',
            ),
            new Response(200, ['Content-Type' => 'application/json'], '{"type":"bogus"}'),
            new Response(502, ['Content-Type' => 'text/html'], 'Bad Gateway'),
        ]);
        $stack = HandlerStack::create($mock);
        $stack->push(Middleware::tap(static function (RequestInterface $req) use (&$fetchCalls): void {
            $fetchCalls++;
        }));
        $oe = new OEmbed(new Client(['handler' => $stack]));

        $cache = new class
        {
            /** @var array<string,mixed> */
            private array $items = [];

            public function get(string $key): mixed
            {
                return $this->items[$key] ?? null;
            }

            public function set(string $key, mixed $value, ?int $ttlMs = null): void
            {
                $this->items[$key] = $value;
            }
        };

        $fromProvider = $oe->oembed('https://93.184.216.34/video/1', [
            'cache' => $cache,
            'maxWidth' => 500,
            'providers' => [
                [
                    'name' => 'CustomBox',
                    'match' => '/^https:\/\/93\.184\.216\.34\/video\//',
                    'endpoint' => 'https://93.184.216.34/oembed-provider',
                ],
            ],
        ]);
        $fromCache = $oe->oembed('https://93.184.216.34/video/1', ['cache' => $cache]);
        $fromDiscovery = $oe->oembed('https://93.184.216.34/discover-page', ['maxHeight' => 400]);

        self::assertSame($ref['fromProvider'], $fromProvider);
        self::assertSame($ref['fromCache'], $fromCache);
        self::assertSame($ref['fromDiscovery'], $fromDiscovery);

        $errors = [
            'invalidUrl' => self::captureErr(static fn () => $oe->oembed(':::bad')),
            'badProto' => self::captureErr(static fn () => $oe->oembed('ftp://93.184.216.34/v')),
            'privateHost' => self::captureErr(static fn () => $oe->oembed('http://127.0.0.1/v')),
            'privateRedirect' => self::captureErr(static fn () => $oe->oembed('https://93.184.216.34/redir-private')),
            'noEndpoint' => self::captureErr(static fn () => $oe->oembed('https://93.184.216.34/no-link')),
            'badJson' => self::captureErr(static fn () => $oe->oembed('https://93.184.216.34/bad-json-page')),
            'badType' => self::captureErr(static fn () => $oe->oembed('https://93.184.216.34/bad-type-page')),
            'httpError' => self::captureErr(static fn () => $oe->oembed('https://93.184.216.34/502')),
        ];
        self::assertSame($ref['errors'], $errors);
        self::assertSame($ref['fetchCalls'], $fetchCalls);
        self::assertSame($ref['ssrfHost'], OEmbed::isPrivateHost('169.254.169.254'));
        self::assertSame(
            $ref['ssrfDns'],
            OEmbed::isHostBlocked('rebind.example', static fn (): array => [['address' => '127.0.0.1', 'family' => 4]]),
        );
        self::assertSame($ref['errorClassCheck'], (new OEmbedError('invalid-url', 'x', 'u'))->errorCode);
    }

    public function test_proxy_agent(): void
    {
        $ref = $this->reference('proxy-agent');

        ProxyAgent::resetProxyAgents();
        $emptyEnv = new ProxyAgent([]);
        self::assertSame($ref['empty'], [
            'url' => $emptyEnv->proxyUrl('https://api.stripe.com/v1'),
            'should' => $emptyEnv->isProxied('https://api.stripe.com/v1'),
            'agentNull' => $emptyEnv->agent('https://api.stripe.com/v1') === null,
            'agentsNull' => $emptyEnv->agents('https://api.stripe.com/v1') === null,
        ]);

        ProxyAgent::resetProxyAgents();
        $routingEnv = [
            'HTTP_PROXY' => 'http://proxy-http:3128',
            'HTTPS_PROXY' => 'http://proxy-https:3129',
            'NO_PROXY' => 'localhost, .internal.corp, exact.test:8080, 10.0.0.1',
        ];
        $pa = new ProxyAgent($routingEnv);
        $a1 = $pa->agent('https://api.stripe.com/v1');
        $a2 = $pa->agent('https://other.vendor.com/x');
        $a3 = $pa->agent('https://api.stripe.com/v1', ['keepAlive' => false]);
        $httpsAgents = $pa->agents('https://api.stripe.com/v1');
        $httpAgents = $pa->agents('http://api.stripe.com/v1');
        ProxyAgent::resetProxyAgents();
        $a4 = $pa->agent('https://api.stripe.com/v1');

        self::assertNotNull($a1);
        self::assertTrue($a1->isDestroyed());
        self::assertNotNull($a4);
        self::assertFalse($a4->isDestroyed());
        self::assertSame('http://proxy-https:3129', $a4->proxyUrl);
        self::assertSame(
            ['proxy' => ['https' => 'http://proxy-https:3129'], 'headers' => ['Connection' => 'keep-alive']],
            $a4->toGuzzleOptions(),
        );

        self::assertSame($ref['routing'], [
            'httpsUrl' => $pa->proxyUrl('https://api.stripe.com/v1'),
            'httpUrl' => $pa->proxyUrl('http://api.stripe.com/v1'),
            'noProxyLocalhost' => $pa->proxyUrl('https://localhost/foo'),
            'noProxySubdomain' => $pa->proxyUrl('https://db.internal.corp/q'),
            'noProxyBaseDomain' => $pa->proxyUrl('https://internal.corp/q'),
            'noProxyPortMatch' => $pa->proxyUrl('http://exact.test:8080/a'),
            'noProxyPortMismatch' => $pa->proxyUrl('http://exact.test:9090/a'),
            'noProxyIp' => $pa->proxyUrl('http://10.0.0.1/a'),
            'memoizedSame' => $a1 === $a2,
            'keepAliveDistinct' => $a1 !== $a3,
            'resetCreatesFresh' => $a1 !== $a4,
            'httpsAgentsKey' => $httpsAgents !== null ? array_keys($httpsAgents) : null,
            'httpAgentsKey' => $httpAgents !== null ? array_keys($httpAgents) : null,
        ]);

        ProxyAgent::resetProxyAgents();
        $wildcard = new ProxyAgent(['ALL_PROXY' => 'http://fallback:8080', 'NO_PROXY' => '*']);
        self::assertSame($ref['wildcard'], [
            'url' => $wildcard->proxyUrl('https://example.com'),
            'should' => $wildcard->isProxied('https://example.com'),
        ]);

        ProxyAgent::resetProxyAgents();
        $allProxy = new ProxyAgent(['ALL_PROXY' => 'http://fallback:8080']);
        self::assertSame($ref['allProxyFallback'], [
            'httpsUrl' => $allProxy->proxyUrl('https://example.com'),
            'httpUrl' => $allProxy->proxyUrl('http://example.com'),
        ]);
        ProxyAgent::resetProxyAgents();
    }

    public function test_smtp(): void
    {
        $ref = $this->reference('smtp');

        $validationErrors = [
            'nullConfig' => self::captureErr(static fn () => SmtpClient::connect(null)),
            'emptyHost' => self::captureErr(static fn () => SmtpClient::connect(['host' => '', 'port' => 587, 'auth' => null])),
            'zeroPort' => self::captureErr(static fn () => SmtpClient::connect(['host' => 'smtp.example.com', 'port' => 0, 'auth' => null])),
            'badAuthType' => self::captureErr(static fn () => SmtpClient::connect(['host' => 'smtp.example.com', 'port' => 587, 'auth' => 'bad'])),
            'missingUser' => self::captureErr(static fn () => SmtpClient::connect(['host' => 'smtp.example.com', 'port' => 587, 'auth' => ['pass' => 'p']])),
            'missingCred' => self::captureErr(static fn () => SmtpClient::connect(['host' => 'smtp.example.com', 'port' => 587, 'auth' => ['user' => 'u']])),
        ];
        self::assertSame($ref['validationErrors'], $validationErrors);

        $builtOptions = [
            'password' => SmtpClient::buildTransportOptions([
                'host' => 'smtp.example.com',
                'port' => 587,
                'requireTLS' => true,
                'auth' => ['user' => 'me@example.com', 'pass' => 'secret-pass'],
            ]),
            'oauth2' => SmtpClient::buildTransportOptions([
                'host' => 'smtp.gmail.com',
                'port' => 465,
                'secure' => true,
                'connectionTimeoutMs' => 5000,
                'socketTimeoutMs' => 6000,
                'greetingTimeoutMs' => 7000,
                'auth' => ['user' => 'me@gmail.com', 'accessToken' => 'ya29.tok'],
            ]),
            'noAuth' => SmtpClient::buildTransportOptions([
                'host' => '127.0.0.1',
                'port' => 1025,
                'auth' => null,
            ]),
        ];
        self::assertSame($ref['builtOptions'], $builtOptions);

        $secret = 'SuperSecretPass!99';
        $user = 'me@example.com';
        $b64Plain = base64_encode("\0{$user}\0{$secret}");
        $b64Raw = base64_encode($secret);

        $state = ['closed' => 0, 'verifyMode' => 'ok', 'sendMode' => 'ok'];
        $transport = new class($state, $secret, $b64Plain, $b64Raw) implements SmtpTransport
        {
            /** @param array{closed:int,verifyMode:string,sendMode:string} $state */
            public function __construct(
                private array &$state,
                private readonly string $secret,
                private readonly string $b64Plain,
                private readonly string $b64Raw,
            ) {}

            public function verify(): void
            {
                $mode = $this->state['verifyMode'];
                if ($mode === 'auth') {
                    throw new SmtpTransportException("535 failed for {$this->secret}", 'EAUTH', 535);
                }
                if ($mode === 'conn') {
                    throw new SmtpTransportException("ECONNREFUSED leaked={$this->b64Plain}", 'ECONNREFUSED');
                }
                if ($mode === 'timeout') {
                    throw new SmtpTransportException('timed out', 'ETIMEDOUT');
                }
                if ($mode === 'tls') {
                    throw new SmtpTransportException('Server requires STARTTLS first');
                }
                if ($mode === 'unknown') {
                    throw new RuntimeException("unexpected {$this->b64Raw}");
                }
            }

            public function sendMail(array $options): array
            {
                if ($this->state['sendMode'] === 'fail') {
                    throw new RuntimeException("rejected with {$this->secret} and {$this->b64Plain}");
                }

                return [
                    'messageId' => '<msg-1@example.com>',
                    'accepted' => ['a@example.com', ['address' => 'b@example.com']],
                    'rejected' => [['address' => 'bad@example.com']],
                    'response' => "250 OK echo={$this->secret} b64={$this->b64Raw}",
                ];
            }

            public function close(): void
            {
                $this->state['closed']++;
            }
        };

        $client = SmtpClient::connect(
            ['host' => 'smtp.example.com', 'port' => 587, 'auth' => ['user' => $user, 'pass' => $secret]],
            static fn (): SmtpTransport => $transport,
        );

        $client->verify();
        $sent = $client->sendMail([
            'from' => 'me@example.com',
            'to' => ['a@example.com', 'b@example.com'],
            'subject' => 'Hi',
            'text' => 'Hello',
        ]);
        self::assertSame($ref['sent'], $sent);

        $state['verifyMode'] = 'auth';
        self::assertSame($ref['errAuth'], self::captureErr(static fn () => $client->verify()));
        $state['verifyMode'] = 'conn';
        self::assertSame($ref['errConn'], self::captureErr(static fn () => $client->verify()));
        $state['verifyMode'] = 'timeout';
        self::assertSame($ref['errTimeout'], self::captureErr(static fn () => $client->verify()));
        $state['verifyMode'] = 'tls';
        self::assertSame($ref['errTls'], self::captureErr(static fn () => $client->verify()));
        $state['verifyMode'] = 'unknown';
        self::assertSame($ref['errUnknownVerify'], self::captureErr(static fn () => $client->verify()));
        $state['sendMode'] = 'fail';
        self::assertSame(
            $ref['errSend'],
            self::captureErr(static fn () => $client->sendMail(['from' => 'me@example.com', 'to' => 'a@example.com', 'subject' => 'x', 'text' => 'y'])),
        );

        // Edge case: secret is substring of '[REDACTED]'
        $shortSecretClient = SmtpClient::connect(
            ['host' => 'smtp.example.com', 'port' => 587, 'auth' => ['user' => 'u', 'pass' => 'RED']],
            static fn (): SmtpTransport => new class implements SmtpTransport
            {
                public function verify(): void {}

                public function sendMail(array $options): array
                {
                    return ['messageId' => '<m2>', 'accepted' => ['a@b.c'], 'rejected' => [], 'response' => '250 RED ok'];
                }

                public function close(): void {}
            },
        );
        self::assertSame(
            $ref['shortSecretSend'],
            $shortSecretClient->sendMail(['from' => 'u@b.c', 'to' => 'a@b.c', 'subject' => 's', 'text' => 't']),
        );

        $client->disconnect();
        $client->disconnect();
        self::assertSame($ref['closed'], $state['closed']);
        self::assertSame($ref['errAfterDisconnectVerify'], self::captureErr(static fn () => $client->verify()));
        self::assertSame(
            $ref['errAfterDisconnectSend'],
            self::captureErr(static fn () => $client->sendMail(['from' => 'me@example.com', 'to' => 'a@example.com', 'subject' => 'x', 'text' => 'y'])),
        );
        self::assertSame($ref['errorClassCheck'], (new SmtpError('send-failed', 'x', 550))->errorCode);

        // Live ephemeral local TCP SMTP handshake + send exercising SocketSmtpTransport without Mailpit
        $smtpServerScript = <<<'PHP'
$srv = stream_socket_server('tcp://127.0.0.1:0', $e, $s);
$name = stream_socket_get_name($srv, false);
echo substr($name, strrpos($name, ':') + 1) . "\n";
flush();
for ($connIdx = 0; $connIdx < 2; $connIdx++) {
    $c = @stream_socket_accept($srv, 5);
    if (!$c) break;
    fwrite($c, "220 mock.smtp.local ESMTP ready\r\n");
    $inData = false;
    while (($line = fgets($c)) !== false) {
        if ($inData) {
            if (rtrim($line, "\r\n") === '.') {
                $inData = false;
                fwrite($c, "250 2.0.0 Queued s3cr3t\r\n");
            }
            continue;
        }
        $trim = trim($line);
        $upper = strtoupper($trim);
        if (str_starts_with($upper, 'EHLO')) {
            fwrite($c, "250-mock.smtp.local\r\n250 AUTH PLAIN LOGIN\r\n");
        } elseif (str_starts_with($upper, 'AUTH PLAIN')) {
            fwrite($c, "235 2.7.0 Authentication successful\r\n");
        } elseif ($upper === 'NOOP' || str_starts_with($upper, 'MAIL FROM') || str_starts_with($upper, 'RCPT TO')) {
            fwrite($c, "250 2.1.0 OK\r\n");
        } elseif ($upper === 'DATA') {
            $inData = true;
            fwrite($c, "354 End data with <CR><LF>.<CR><LF>\r\n");
        } elseif ($upper === 'QUIT') {
            fwrite($c, "221 2.0.0 Bye\r\n");
            break;
        } else {
            fwrite($c, "250 OK\r\n");
        }
    }
    fclose($c);
}
fclose($srv);
PHP;

        [$proc, $port] = self::startLocalTcpServer($smtpServerScript);
        try {
            $live = SmtpClient::connect([
                'host' => '127.0.0.1',
                'port' => $port,
                'secure' => false,
                'auth' => ['user' => 'u@example.com', 'pass' => 's3cr3t'],
            ]);
            $live->verify();
            $liveResult = $live->sendMail([
                'from' => 'Sender <u@example.com>',
                'to' => 'rcpt@example.com',
                'subject' => 'Live Socket Test',
                'text' => 'Plain body',
                'html' => '<p>HTML body</p>',
                'attachments' => [
                    ['filename' => 'hi.txt', 'content' => 'hello', 'contentType' => 'text/plain'],
                ],
                'headers' => ['X-Test' => '1'],
            ]);
            self::assertNotSame('', $liveResult['messageId']);
            self::assertSame(['rcpt@example.com'], $liveResult['accepted']);
            self::assertSame([], $liveResult['rejected']);
            self::assertSame('250 2.0.0 Queued [REDACTED]', $liveResult['response']);
            $live->disconnect();
        } finally {
            $proc->stop();
        }
    }
}
