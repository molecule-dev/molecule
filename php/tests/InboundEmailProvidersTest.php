<?php

declare(strict_types=1);

namespace Molecule\Tests;

use ArrayObject;
use DateTimeImmutable;
use DateTimeZone;
use GuzzleHttp\Client;
use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Request;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Contracts\EmailTransport;
use Molecule\Core\ConfigurationError;
use Molecule\Core\EmailsInbound;
use Molecule\Emails;
use Molecule\Providers\AgentMailInbound;
use Molecule\Providers\AgentMailInboundApiError;
use Molecule\Providers\AgentMailInboundUtilities;
use Molecule\Providers\MailgunInbound;
use Molecule\Providers\MailgunInboundUtilities;
use Molecule\Providers\SesInbound;
use Molecule\Providers\SesInboundUtilities;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\RequestInterface;
use Psr\Http\Message\ResponseInterface;
use Symfony\Component\Process\Process;
use Throwable;

final class InboundEmailProvidersTest extends TestCase
{
    /** @var array<string,mixed>|null */
    private static ?array $ref = null;

    /** @return array<string,mixed> */
    private static function ref(): array
    {
        if (self::$ref === null) {
            $process = new Process(['node', __DIR__.'/published/inbound-email-providers.mjs']);
            $process->setTimeout(30);
            /** @var array<string,mixed> $decoded */
            $decoded = json_decode($process->mustRun()->getOutput(), true, 512, JSON_THROW_ON_ERROR);
            self::$ref = $decoded;
        }

        return self::$ref;
    }

    /**
     * Normalizes a PHP InboundEmail array so `receivedAt` (DateTimeImmutable)
     * compares directly against Node's `Date.prototype.toISOString()`.
     *
     * @param  array<string,mixed>  $email
     * @return array<string,mixed>
     */
    private static function normalizeEmail(array $email): array
    {
        if (isset($email['receivedAt']) && $email['receivedAt'] instanceof DateTimeImmutable) {
            $email['receivedAt'] = $email['receivedAt']
                ->setTimezone(new DateTimeZone('UTC'))
                ->format('Y-m-d\TH:i:s.v\Z');
        }

        return $email;
    }

    /**
     * @param  callable():mixed  $fn
     * @return array{
     *   ok:bool,
     *   message?:string,
     *   statusCode:?int,
     *   errorKey:?string,
     *   code:?string,
     *   errorName:?string,
     *   fix:?string,
     *   retryAfterSeconds:?int
     * }
     */
    private static function captureError(callable $fn): array
    {
        try {
            $fn();

            return [
                'ok' => true,
                'statusCode' => null,
                'errorKey' => null,
                'code' => null,
                'errorName' => null,
                'fix' => null,
                'retryAfterSeconds' => null,
            ];
        } catch (ConfigurationError $e) {
            return [
                'ok' => false,
                'message' => $e->getMessage(),
                'statusCode' => $e->statusCode,
                'errorKey' => $e->errorKey,
                'code' => null,
                'errorName' => null,
                'fix' => null,
                'retryAfterSeconds' => null,
            ];
        } catch (AgentMailInboundApiError $e) {
            return [
                'ok' => false,
                'message' => $e->getMessage(),
                'statusCode' => $e->statusCode,
                'errorKey' => null,
                'code' => $e->errorCode,
                'errorName' => $e->errorName,
                'fix' => $e->fix,
                'retryAfterSeconds' => $e->retryAfterSeconds,
            ];
        } catch (Throwable $e) {
            return [
                'ok' => false,
                'message' => $e->getMessage(),
                'statusCode' => null,
                'errorKey' => null,
                'code' => null,
                'errorName' => null,
                'fix' => null,
                'retryAfterSeconds' => null,
            ];
        }
    }

    /**
     * @param  array<string,mixed>  $expected
     * @param  array<string,mixed>  $actual
     */
    private static function assertErrorParity(array $expected, array $actual, string $label = ''): void
    {
        self::assertSame($expected['ok'], $actual['ok'], $label.' ok');
        self::assertSame($expected['message'], $actual['message'], $label.' message');
        self::assertSame($expected['statusCode'], $actual['statusCode'], $label.' statusCode');
        self::assertSame($expected['errorKey'], $actual['errorKey'], $label.' errorKey');
        self::assertSame($expected['code'], $actual['code'], $label.' code');
        self::assertSame($expected['errorName'], $actual['errorName'], $label.' errorName');
        self::assertSame($expected['fix'], $actual['fix'], $label.' fix');
        self::assertSame($expected['retryAfterSeconds'], $actual['retryAfterSeconds'], $label.' retryAfterSeconds');
    }

    /**
     * @param  list<Response|Throwable>  $responses
     * @param  ArrayObject<int,array{request:RequestInterface,response:?ResponseInterface,error:mixed,options:array<mixed>}>  $history
     */
    private static function mockGuzzle(array $responses, ArrayObject $history): Client
    {
        $history->exchangeArray([]);
        $mock = new MockHandler($responses);
        $stack = HandlerStack::create($mock);
        $stack->push(Middleware::history($history));

        return new Client(['handler' => $stack]);
    }

    /**
     * @param  ArrayObject<int,array{request:RequestInterface,response:?ResponseInterface,error:mixed,options:array<mixed>}>  $history
     * @return list<array{method:string,url:string,authorization:?string,contentType:?string,body:?string}>
     */
    private static function summarizeHistory(ArrayObject $history): array
    {
        $out = [];
        foreach ($history as $tx) {
            $req = $tx['request'];
            $body = (string) $req->getBody();
            $out[] = [
                'method' => $req->getMethod(),
                'url' => (string) $req->getUri(),
                'authorization' => $req->hasHeader('Authorization') ? $req->getHeaderLine('Authorization') : null,
                'contentType' => $req->hasHeader('Content-Type') ? $req->getHeaderLine('Content-Type') : null,
                'body' => $body !== '' ? $body : null,
            ];
        }

        return $out;
    }

    /**
     * @param  array{
     *   apiKey?:?string,
     *   webhookSecret?:?string,
     *   inboxId?:?string,
     *   baseUrl?:?string,
     *   replayWindowSeconds?:int|string|null
     * }  $config
     * @param  list<Response|Throwable>  $responses
     * @param  ArrayObject<int,array{request:RequestInterface,response:?ResponseInterface,error:mixed,options:array<mixed>}>  $history
     * @param  \Closure():int  $clock
     * @return array{0:EmailsInbound,1:AgentMailInbound}
     */
    private static function makeAgentMailService(
        array $config,
        array $responses,
        ArrayObject $history,
        \Closure $clock,
    ): array {
        $client = self::mockGuzzle($responses, $history);
        $provider = new AgentMailInbound($config + ['now' => $clock], $client);
        $service = new EmailsInbound(new Bonds);
        $service->setProvider($provider);

        return [$service, $provider];
    }

    /**
     * @param  array{topicArn?:?string,accountId?:?string}  $config
     * @param  list<Response|Throwable>  $responses
     * @param  ArrayObject<int,array{request:RequestInterface,response:?ResponseInterface,error:mixed,options:array<mixed>}>  $history
     * @return array{0:EmailsInbound,1:SesInbound}
     */
    private static function makeSesService(
        EmailTransport $transport,
        array $config,
        array $responses,
        ArrayObject $history,
    ): array {
        $bonds = new Bonds;
        (new Emails($bonds))->setTransport($transport);
        $client = self::mockGuzzle($responses, $history);
        $provider = new SesInbound($bonds, $config, $client);
        $service = new EmailsInbound($bonds);
        $service->setProvider($provider);

        return [$service, $provider];
    }

    public function test_emails_inbound_agentmail(): void
    {
        /** @var array<string,mixed> $ref */
        $ref = self::ref()['agentmail'];
        /** @var array<string,mixed> $fx */
        $fx = $ref['fixtures'];
        /** @var int $nowMs */
        $nowMs = $ref['nowMs'];
        $clock = static fn (): int => $nowMs;

        self::assertSame($ref['secretDefinitions'], AgentMailInbound::secretDefinitions());

        /** @var ArrayObject<int,array{request:RequestInterface,response:?ResponseInterface,error:mixed,options:array<mixed>}> $history */
        $history = new ArrayObject;
        $makeService = static fn (array $config, array $responses = []): array => self::makeAgentMailService($config, array_values($responses), $history, $clock);

        // Signature verification matrix via EmailsInbound bond service
        [$service] = $makeService([
            'apiKey' => $fx['apiKey'],
            'webhookSecret' => $fx['secret'],
        ]);
        self::assertSame($ref['supportsReply'], $service->supportsReply());

        /** @var array<string,mixed> $hdrs */
        $hdrs = $fx['headers'];
        /** @var string $minBody */
        $minBody = $fx['minBody'];

        $actualVerify = [
            'validSvix' => $service->verifySignature($hdrs['validSvix'], $minBody),
            'validWebhookAlias' => $service->verifySignature($hdrs['validWebhookAlias'], $minBody),
            'validMixedCase' => $service->verifySignature($hdrs['validMixedCase'], $minBody),
            'rotatedSig' => $service->verifySignature($hdrs['rotatedSig'], $minBody),
            'wrongSig' => $service->verifySignature($hdrs['wrongSig'], $minBody),
            'wrongSecret' => $service->verifySignature($hdrs['wrongSecretSig'], $minBody),
            'tamperedBody' => $service->verifySignature($hdrs['validSvix'], str_replace('"hi"', '"hacked"', $minBody)),
            'stale' => $service->verifySignature($hdrs['staleSig'], $minBody),
            'badTs1' => $service->verifySignature($hdrs['badTs1'], $minBody),
            'badTs2' => $service->verifySignature($hdrs['badTs2'], $minBody),
            'missingHeaders' => $service->verifySignature([], $minBody),
            'v2Only' => $service->verifySignature($hdrs['v2Only'], $minBody),
        ];

        [$tightService] = $makeService([
            'apiKey' => $fx['apiKey'],
            'webhookSecret' => $fx['secret'],
            'replayWindowSeconds' => '1',
        ]);
        $actualVerify['tightReplayWindow'] = $tightService->verifySignature($hdrs['tenSecAgo'], $minBody);

        [$svixWorkedService] = $makeService([
            'apiKey' => $fx['apiKey'],
            'webhookSecret' => 'whsec_'.base64_encode(str_repeat('a', 18)),
        ]);
        $actualVerify['svixWorkedExample'] = $svixWorkedService->verifySignature(
            $hdrs['svixWorkedHeaders'],
            $hdrs['svixWorkedBody'],
        );
        self::assertSame($ref['verify'], $actualVerify);

        // Missing AGENTMAIL_WEBHOOK_SECRET -> tagged 503 ConfigurationError
        [$noSecretService] = $makeService([
            'apiKey' => $fx['apiKey'],
            'webhookSecret' => '',
        ]);
        self::assertErrorParity(
            $ref['missingSecretError'],
            self::captureError(static fn () => $noSecretService->verifySignature($hdrs['validSvix'], $minBody)),
            'agentmail missingSecretError',
        );

        // Full parse with 2 attachment two-step downloads
        [$fullService] = $makeService(
            ['apiKey' => $fx['apiKey'], 'webhookSecret' => $fx['secret']],
            [
                new Response(200, ['Content-Type' => 'application/json'], (string) json_encode([
                    'attachment_id' => 'att_1',
                    'size' => 5,
                    'filename' => 'photo.png',
                    'content_type' => 'image/png',
                    'download_url' => 'https://files.agentmail.example/att_1?sig=one',
                ])),
                new Response(200, [], 'hello'),
                new Response(200, ['Content-Type' => 'application/json'], (string) json_encode([
                    'attachment_id' => 'att_2',
                    'size' => 3,
                    'download_url' => 'https://files.agentmail.example/att_2?sig=two',
                ])),
                new Response(200, [], 'PDF'),
            ],
        );
        $fullParsed = $fullService->parseWebhookPayload([], (string) json_encode($fx['fullEvent']));
        self::assertIsArray($fullParsed);
        self::assertSame($ref['fullEmail'], self::normalizeEmail($fullParsed));

        $actualFullCalls = self::summarizeHistory($history);
        self::assertCount(count($ref['fullFetchCalls']), $actualFullCalls);
        foreach ($ref['fullFetchCalls'] as $idx => $expectedCall) {
            self::assertSame($expectedCall['method'], $actualFullCalls[$idx]['method']);
            self::assertSame($expectedCall['url'], $actualFullCalls[$idx]['url']);
            self::assertSame($expectedCall['headers']['authorization'] ?? null, $actualFullCalls[$idx]['authorization']);
        }

        // Minimal + from_ + spam variant + bad attachments skipped + created_at fallback (0 HTTP calls)
        [$minService] = $makeService(['apiKey' => $fx['apiKey'], 'webhookSecret' => $fx['secret']]);
        $fromAltParsed = $minService->parseWebhookPayload([], $fx['fromAltEvent']);
        self::assertIsArray($fromAltParsed);
        self::assertSame($ref['fromAltEmail'], self::normalizeEmail($fromAltParsed));
        self::assertCount(0, $history);

        // 1 MB cap body hydration + custom AGENTMAIL_BASE_URL with trailing slash
        [$hydrateService] = $makeService(
            [
                'apiKey' => $fx['apiKey'],
                'webhookSecret' => $fx['secret'],
                'baseUrl' => 'https://api.agentmail.eu/',
            ],
            [
                new Response(200, ['Content-Type' => 'application/json'], (string) json_encode([
                    'inbox_id' => 'ignored',
                    'message_id' => 'ignored',
                    'subject' => 'Big one',
                    'text' => 'hydrated body',
                    'html' => '<p>big</p>',
                    'headers' => ['X-Big' => 'yes'],
                ])),
            ],
        );
        $hydrated = $hydrateService->parseWebhookPayload([], $fx['hydrateEvent']);
        self::assertIsArray($hydrated);
        self::assertSame($ref['hydratedEmail'], self::normalizeEmail($hydrated));
        $hydrateCalls = self::summarizeHistory($history);
        self::assertCount(1, $hydrateCalls);
        self::assertSame($ref['hydrateFetchCalls'][0]['url'], $hydrateCalls[0]['url']);
        self::assertSame($ref['hydrateFetchCalls'][0]['headers']['authorization'], $hydrateCalls[0]['authorization']);

        // Missing AGENTMAIL_API_KEY on hydration -> tagged 503 ConfigurationError, 0 HTTP calls
        [$noKeyHydrateService] = $makeService(['apiKey' => '', 'webhookSecret' => $fx['secret']]);
        self::assertErrorParity(
            $ref['missingApiKeyHydrate'],
            self::captureError(static fn () => $noKeyHydrateService->parseWebhookPayload([], $fx['hydrateEvent'])),
            'agentmail missingApiKeyHydrate',
        );
        self::assertCount(0, $history);

        // Configured inbox mismatch
        [$wrongInboxService] = $makeService([
            'apiKey' => $fx['apiKey'],
            'webhookSecret' => $fx['secret'],
            'inboxId' => 'inbox_other',
        ]);
        self::assertErrorParity(
            $ref['inboxMismatchError'],
            self::captureError(static fn () => $wrongInboxService->parseWebhookPayload([], $minBody)),
            'agentmail inboxMismatchError',
        );

        // Parse error cases
        $parseErrorCases = [
            'invalidJson' => static fn () => $minService->parseWebhookPayload([], 'not json'),
            'jsonArray' => static fn () => $minService->parseWebhookPayload([], '[]'),
            'missingEventType' => static fn () => $minService->parseWebhookPayload([], ['message' => []]),
            'nonInboundEvent' => static fn () => $minService->parseWebhookPayload([], [
                'event_type' => 'message.sent',
                'message' => ['inbox_id' => $fx['inboxId'], 'message_id' => $fx['messageId']],
            ]),
            'missingMessageIds' => static fn () => $minService->parseWebhookPayload([], [
                'event_type' => 'message.received',
                'message' => ['inbox_id' => $fx['inboxId']],
            ]),
        ];
        foreach ($parseErrorCases as $name => $call) {
            self::assertErrorParity($ref['parseErrors'][$name], self::captureError($call), "agentmail parseErrors.$name");
        }

        // 429 rate limit during attachment download
        [$rateLimitService] = $makeService(
            ['apiKey' => $fx['apiKey'], 'webhookSecret' => $fx['secret']],
            [
                new Response(429, ['Content-Type' => 'application/json', 'Retry-After' => '12'], (string) json_encode([
                    'name' => 'RateLimitError',
                    'code' => 'rate_limit_exceeded',
                    'message' => 'Slow down.',
                ])),
            ],
        );
        self::assertErrorParity(
            $ref['rateLimitError'],
            self::captureError(static fn () => $rateLimitService->parseWebhookPayload([], (string) json_encode($fx['fullEvent']))),
            'agentmail rateLimitError',
        );

        // Reply dispatch via memoized inbox + attachments + headers (subject/from ignored)
        [$replyService, $replyProvider] = $makeService(
            ['apiKey' => $fx['apiKey'], 'webhookSecret' => $fx['secret']],
            [
                new Response(200, ['Content-Type' => 'application/json'], (string) json_encode([
                    'message_id' => '<reply-1@agentmail.to>',
                    'thread_id' => 'thd_1',
                ])),
            ],
        );
        $parsedForReply = $replyService->parseWebhookPayload([], $minBody);
        self::assertIsArray($parsedForReply);
        $replyResult = $replyService->replyTo($parsedForReply, $fx['replyPayload']);
        self::assertSame($ref['replyResult'], $replyResult);
        $replyCalls = self::summarizeHistory($history);
        self::assertCount(1, $replyCalls);
        self::assertSame($ref['replyFetchCalls'][0]['method'], $replyCalls[0]['method']);
        self::assertSame($ref['replyFetchCalls'][0]['url'], $replyCalls[0]['url']);
        self::assertSame($ref['replyFetchCalls'][0]['headers']['authorization'], $replyCalls[0]['authorization']);
        self::assertSame($ref['replyFetchCalls'][0]['headers']['content-type'], $replyCalls[0]['contentType']);
        self::assertSame(
            json_decode((string) $ref['replyFetchCalls'][0]['body'], true, 512, JSON_THROW_ON_ERROR),
            json_decode((string) $replyCalls[0]['body'], true, 512, JSON_THROW_ON_ERROR),
        );

        // Reply after resetInboxMemo without AGENTMAIL_INBOX_ID -> throws
        $replyProvider->resetInboxMemo();
        self::assertErrorParity(
            $ref['unknownInboxReplyError'],
            self::captureError(static fn () => $replyService->replyTo($parsedForReply, ['textBody' => 'later'])),
            'agentmail unknownInboxReplyError',
        );

        // Reply with AGENTMAIL_INBOX_ID configured
        [$configuredReplyService] = $makeService(
            [
                'apiKey' => $fx['apiKey'],
                'webhookSecret' => $fx['secret'],
                'inboxId' => 'inbox_configured',
            ],
            [
                new Response(200, ['Content-Type' => 'application/json'], (string) json_encode([
                    'message_id' => '<reply-2@agentmail.to>',
                ])),
            ],
        );
        self::assertSame(
            $ref['configuredInboxReply'],
            $configuredReplyService->replyTo($parsedForReply, ['textBody' => 'later']),
        );
        $cfgCalls = self::summarizeHistory($history);
        self::assertSame($ref['configuredInboxReplyCalls'][0]['url'], $cfgCalls[0]['url']);

        // Reply 401 JSON envelope error (never leaks API key)
        [$err401Service] = $makeService(
            [
                'apiKey' => $fx['apiKey'],
                'webhookSecret' => $fx['secret'],
                'inboxId' => 'inbox_configured',
            ],
            [
                new Response(401, ['Content-Type' => 'application/json'], (string) json_encode([
                    'name' => 'UnauthorizedError',
                    'code' => 'unknown_api_key',
                    'message' => 'API key not recognised.',
                    'fix' => 'Create a new key in the console.',
                ])),
            ],
        );
        $actual401 = self::captureError(static fn () => $err401Service->replyTo($parsedForReply, ['textBody' => 'x']));
        self::assertErrorParity($ref['reply401Error'], $actual401, 'agentmail reply401Error');
        self::assertStringNotContainsString($fx['apiKey'], (string) ($actual401['message'] ?? ''));

        // Reply 413 plain text error
        [$err413Service] = $makeService(
            [
                'apiKey' => $fx['apiKey'],
                'webhookSecret' => $fx['secret'],
                'inboxId' => 'inbox_configured',
            ],
            [new Response(413, [], 'Request entity too large')],
        );
        self::assertErrorParity(
            $ref['reply413Error'],
            self::captureError(static fn () => $err413Service->replyTo($parsedForReply, ['textBody' => 'x'])),
            'agentmail reply413Error',
        );

        // Reply 429 HTTP-date Retry-After
        [$err429DateService] = $makeService(
            [
                'apiKey' => $fx['apiKey'],
                'webhookSecret' => $fx['secret'],
                'inboxId' => 'inbox_configured',
            ],
            [
                new Response(429, ['Content-Type' => 'application/json', 'Retry-After' => $fx['retryDate']], (string) json_encode([
                    'code' => 'rate_limit_exceeded',
                    'message' => 'Too many requests.',
                ])),
            ],
        );
        self::assertErrorParity(
            $ref['reply429DateError'],
            self::captureError(static fn () => $err429DateService->replyTo($parsedForReply, ['textBody' => 'x'])),
            'agentmail reply429DateError',
        );

        // Reply missing AGENTMAIL_API_KEY
        [$noKeyReplyService] = $makeService([
            'apiKey' => '',
            'webhookSecret' => $fx['secret'],
            'inboxId' => 'inbox_configured',
        ]);
        self::assertErrorParity(
            $ref['replyMissingKeyError'],
            self::captureError(static fn () => $noKeyReplyService->replyTo($parsedForReply, ['textBody' => 'x'])),
            'agentmail replyMissingKeyError',
        );

        // Utilities parity
        self::assertSame(
            $ref['utilities']['parseSignatureHeader'],
            AgentMailInboundUtilities::parseSignatureHeader('v2,other v1,ok ,broken nocomma v1,'),
        );
        self::assertSame($ref['utilities']['normalizeAddressList'], [
            'single' => AgentMailInboundUtilities::normalizeAddressList(' alice@example.com '),
            'mixed' => AgentMailInboundUtilities::normalizeAddressList(['a@x', '', ' b@y ', 42, null]),
            'obj' => AgentMailInboundUtilities::normalizeAddressList(['not' => 'an address']),
        ]);
        self::assertSame(
            $ref['utilities']['lowercaseHeaderMap'],
            AgentMailInboundUtilities::lowercaseHeaderMap([
                'Received' => 'one',
                'received' => 'two',
                'X-Multi' => ['a', 'b', 3],
                'X-Num' => 7,
            ]),
        );
        self::assertSame($ref['utilities']['unwrapMessageId'], [
            AgentMailInboundUtilities::unwrapMessageId('<abc@x>'),
            AgentMailInboundUtilities::unwrapMessageId('abc@x'),
            AgentMailInboundUtilities::unwrapMessageId('   '),
        ]);
        self::assertSame($ref['utilities']['parseRetryAfterSeconds'], [
            AgentMailInboundUtilities::parseRetryAfterSeconds('30', $nowMs),
            AgentMailInboundUtilities::parseRetryAfterSeconds($fx['retryDate'], $nowMs),
            AgentMailInboundUtilities::parseRetryAfterSeconds('Tue, 01 Sep 2020 09:00:00 GMT', $nowMs),
            AgentMailInboundUtilities::parseRetryAfterSeconds('soon', $nowMs),
        ]);
    }

    public function test_emails_inbound_mailgun(): void
    {
        /** @var array<string,mixed> $ref */
        $ref = self::ref()['mailgun'];
        /** @var array<string,mixed> $fx */
        $fx = $ref['fixtures'];
        /** @var int $nowMs */
        $nowMs = $ref['nowMs'];
        $clock = static fn (): int => $nowMs;

        self::assertSame($ref['secretDefinitions'], MailgunInbound::secretDefinitions());

        $sentMails = [];
        $transport = new class($sentMails) implements EmailTransport
        {
            /** @param list<array<string,mixed>> $sent */
            public function __construct(private array &$sent) {}

            public function sendMail(array $message): array
            {
                $recorded = $message;
                if (isset($recorded['attachments']) && is_array($recorded['attachments'])) {
                    $recorded['attachments'] = array_map(static function (array $a): array {
                        $a['content'] = base64_encode((string) ($a['content'] ?? ''));

                        return $a;
                    }, $recorded['attachments']);
                }
                $this->sent[] = $recorded;

                return [
                    'accepted' => [$message['to']],
                    'rejected' => [],
                    'messageId' => 'mg-reply-'.count($this->sent),
                ];
            }
        };

        $makeService = static function (array $config) use ($transport, $clock): EmailsInbound {
            $bonds = new Bonds;
            (new Emails($bonds))->setTransport($transport);
            $service = new EmailsInbound($bonds);
            $service->setProvider(new MailgunInbound($bonds, $config + ['now' => $clock]));

            return $service;
        };

        $service = $makeService(['apiKey' => $fx['apiKey'], 'webhookSigningKey' => '']);
        self::assertSame($ref['supportsReply'], $service->supportsReply());

        $actualVerify = [
            'valid' => $service->verifySignature([], $fx['validForm']),
            'upperHex' => $service->verifySignature([], $fx['upperForm']),
            'wrongSig' => $service->verifySignature([], $fx['wrongSigForm']),
            'stale' => $service->verifySignature([], $fx['staleForm']),
            'nonNumericTs' => $service->verifySignature([], $fx['nonNumericTsForm']),
            'missingFields' => $service->verifySignature([], 'Subject=hi'),
        ];

        $tightService = $makeService([
            'apiKey' => $fx['apiKey'],
            'webhookSigningKey' => '',
            'replayWindowSeconds' => '1',
        ]);
        $actualVerify['tightReplayWindow'] = $tightService->verifySignature([], $fx['tenSecAgoForm']);

        $webhookKeyService = $makeService([
            'apiKey' => $fx['apiKey'],
            'webhookSigningKey' => $fx['webhookKey'],
        ]);
        $actualVerify['prefersWebhookKey_valid'] = $webhookKeyService->verifySignature([], $fx['webhookKeyForm']);
        $actualVerify['prefersWebhookKey_apiKeyRejected'] = $webhookKeyService->verifySignature([], $fx['validForm']);

        self::assertSame($ref['verify'], $actualVerify);

        // Missing signing key -> tagged 503 ConfigurationError
        $noKeyService = $makeService(['apiKey' => '', 'webhookSigningKey' => '']);
        self::assertErrorParity(
            $ref['missingKeyError'],
            self::captureError(static fn () => $noKeyService->verifySignature([], $fx['validForm'])),
            'mailgun missingKeyError',
        );

        // Payload parsing parity
        $fullParsed = $service->parseWebhookPayload([], $fx['fullFormBody']);
        self::assertIsArray($fullParsed);
        self::assertSame($ref['fullEmail'], self::normalizeEmail($fullParsed));

        $attachParsed = $service->parseWebhookPayload([], $fx['attachFormBody']);
        self::assertIsArray($attachParsed);
        self::assertSame($ref['attachEmail'], self::normalizeEmail($attachParsed));

        $fallback1 = $service->parseWebhookPayload([], $fx['fallbackAttempt1']);
        $fallback2 = $service->parseWebhookPayload([], $fx['fallbackAttempt2']);
        self::assertIsArray($fallback1);
        self::assertIsArray($fallback2);
        self::assertSame($ref['fallback1'], self::normalizeEmail($fallback1));
        self::assertSame($ref['fallback2'], self::normalizeEmail($fallback2));
        self::assertSame($fallback1['id'], $fallback2['id']);

        $preParsed = $service->parseWebhookPayload([], $fx['preParsedBody']);
        self::assertIsArray($preParsed);
        self::assertSame($ref['preParsedEmail'], self::normalizeEmail($preParsed));

        $edgeParsed = $service->parseWebhookPayload([], $fx['edgeFormBody']);
        self::assertIsArray($edgeParsed);
        self::assertSame($ref['edgeEmail'], self::normalizeEmail($edgeParsed));

        // Direct utility check for duplicate keys
        self::assertSame(
            ['From' => 'a', 'a.b' => 'hello world'],
            MailgunInboundUtilities::parseFormBody('From=a&From=b&a.b=hello+world'),
        );

        // Reply dispatch parity
        $reply1 = $service->replyTo(
            [
                'id' => 'orig-1',
                'from' => 'alice@example.com',
                'to' => ['support@helpdesk.example'],
                'subject' => 'Help',
                'headers' => [],
                'receivedAt' => new DateTimeImmutable('@'.intdiv($nowMs, 1000)),
                'messageId' => 'orig-1',
                'references' => ['prev-0'],
            ],
            [
                'textBody' => 'We received your request.',
                'htmlBody' => '<p>We received your request.</p>',
                'headers' => ['X-Custom' => 'val'],
                'attachments' => [
                    [
                        'name' => 'note.txt',
                        'contentType' => 'text/plain',
                        'contentBase64' => base64_encode('hello world'),
                        'contentId' => 'cid-1',
                    ],
                ],
            ],
        );
        self::assertSame($ref['reply1'], $reply1);

        $reply2 = $service->replyTo(
            [
                'id' => 'o2',
                'from' => 'a@x',
                'to' => ['b@y'],
                'subject' => 'S',
                'headers' => [],
                'receivedAt' => new DateTimeImmutable('@'.intdiv($nowMs, 1000)),
            ],
            [
                'from' => 'override@desk.example',
                'subject' => 'Custom Subject',
                'textBody' => 'hi',
            ],
        );
        self::assertSame($ref['reply2'], $reply2);
        self::assertSame($ref['sentMails'], $sentMails);

        // Missing from & empty original to -> throws without calling transport
        $countBefore = count($sentMails);
        self::assertErrorParity(
            $ref['missingFromReplyError'],
            self::captureError(static fn () => $service->replyTo(
                [
                    'id' => 'o3',
                    'from' => 'a@x',
                    'to' => [],
                    'subject' => 'S',
                    'headers' => [],
                    'receivedAt' => new DateTimeImmutable('@'.intdiv($nowMs, 1000)),
                ],
                ['textBody' => 'hi'],
            )),
            'mailgun missingFromReplyError',
        );
        self::assertCount($countBefore, $sentMails);
    }

    public function test_emails_inbound_ses(): void
    {
        /** @var array<string,mixed> $ref */
        $ref = self::ref()['ses'];
        /** @var array<string,mixed> $fx */
        $fx = $ref['fixtures'];

        self::assertSame($ref['secretDefinitions'], SesInbound::secretDefinitions());

        $sentMails = [];
        $transport = new class($sentMails) implements EmailTransport
        {
            /** @param list<array<string,mixed>> $sent */
            public function __construct(private array &$sent) {}

            public function sendMail(array $message): array
            {
                $recorded = $message;
                if (isset($recorded['attachments']) && is_array($recorded['attachments'])) {
                    $recorded['attachments'] = array_map(static function (array $a): array {
                        $a['content'] = base64_encode((string) ($a['content'] ?? ''));

                        return $a;
                    }, $recorded['attachments']);
                }
                $this->sent[] = $recorded;

                return [
                    'accepted' => [$message['to']],
                    'rejected' => [],
                    'messageId' => 'ses-reply-'.count($this->sent),
                ];
            }
        };

        /** @var ArrayObject<int,array{request:RequestInterface,response:?ResponseInterface,error:mixed,options:array<mixed>}> $history */
        $history = new ArrayObject;
        $makeService = static fn (array $config, array $responses = []): array => self::makeSesService($transport, $config, array_values($responses), $history);

        // Fail-closed when neither pin configured
        [$noPinService] = $makeService(['topicArn' => '', 'accountId' => '']);
        self::assertSame($ref['supportsReply'], $noPinService->supportsReply());
        self::assertErrorParity(
            $ref['failClosedError'],
            self::captureError(static fn () => $noPinService->verifySignature([], $fx['notifV1Body'])),
            'ses failClosedError',
        );

        [$wsPinService] = $makeService(['topicArn' => '   ', 'accountId' => '']);
        self::assertErrorParity(
            $ref['whitespacePinError'],
            self::captureError(static fn () => $wsPinService->verifySignature([], $fx['notifV1Body'])),
            'ses whitespacePinError',
        );

        // Topic ARN pin + cert caching + invalid/SSRF/foreign-topic rejections
        [$topicService] = $makeService(
            ['topicArn' => $fx['topicArn'], 'accountId' => ''],
            [new Response(200, ['Content-Type' => 'application/x-pem-file'], $fx['certPem'])],
        );

        $actualVerify = [
            'validV1' => $topicService->verifySignature([], $fx['notifV1Body']),
            'validV2Cached' => $topicService->verifySignature([], $fx['notifV2Body']),
            'fetchCountAfterTwoValid' => count($history),
            'validSubConfirm' => $topicService->verifySignature([], $fx['subConfirmBody']),
            'wrongSig' => $topicService->verifySignature([], $fx['wrongSigBody']),
            'badJson' => $topicService->verifySignature([], 'not json'),
            'missingFields' => $topicService->verifySignature([], (string) json_encode(['Type' => 'Notification'])),
            'badVersion' => $topicService->verifySignature([], $fx['badVersionBody']),
            'foreignTopic' => $topicService->verifySignature([], $fx['foreignTopicBody']),
            'attackerUrl' => $topicService->verifySignature([], $fx['attackerUrlBody']),
            's3Url' => $topicService->verifySignature([], $fx['s3UrlBody']),
        ];
        // Foreign topic & SSRF URLs must NOT trigger additional cert fetches!
        self::assertCount(1, $history);

        // Cert fetch failure cases
        [$http500Service] = $makeService(
            ['topicArn' => $fx['topicArn'], 'accountId' => ''],
            [new Response(500, [], '')],
        );
        $actualVerify['certHttp500'] = $http500Service->verifySignature([], $fx['notifV1Body']);

        [$notPemService] = $makeService(
            ['topicArn' => $fx['topicArn'], 'accountId' => ''],
            [new Response(200, [], 'not-a-cert')],
        );
        $actualVerify['certNotPem'] = $notPemService->verifySignature([], $fx['notifV1Body']);

        [$netErrService] = $makeService(
            ['topicArn' => $fx['topicArn'], 'accountId' => ''],
            [new ConnectException('network timeout', new Request('GET', $fx['allowedCertUrl']))],
        );
        $actualVerify['certNetworkError'] = $netErrService->verifySignature([], $fx['notifV1Body']);

        // Account ID pin (12-digit TopicArn account; foreign/short/path-spoof all rejected without fetch)
        [$acctService] = $makeService(
            ['topicArn' => '', 'accountId' => $fx['accountId']],
            [new Response(200, ['Content-Type' => 'application/x-pem-file'], $fx['certPem'])],
        );
        $actualVerify['accountPinValid'] = $acctService->verifySignature([], $fx['notifV1Body']);
        $actualVerify['accountPinForeign'] = $acctService->verifySignature([], $fx['foreignTopicBody']);
        $actualVerify['accountPinShort'] = $acctService->verifySignature([], $fx['shortAccountBody']);
        $actualVerify['accountPinPathSpoof'] = $acctService->verifySignature([], $fx['pathSpoofBody']);
        self::assertCount(1, $history);

        self::assertSame($ref['verify'], $actualVerify);

        // SSRF URL allowlist matrix parity
        $actualAllowlist = [];
        foreach (array_keys($ref['certUrlAllowlist']) as $url) {
            $actualAllowlist[$url] = SesInboundUtilities::isAllowedSigningCertUrl((string) $url);
        }
        self::assertSame($ref['certUrlAllowlist'], $actualAllowlist);

        // Canonical string parity
        self::assertSame(
            $ref['canonicalNotif'],
            SesInboundUtilities::buildSnsCanonicalString(json_decode($fx['notifV1Body'], true, 512, JSON_THROW_ON_ERROR)),
        );
        self::assertSame(
            $ref['canonicalSubConfirm'],
            SesInboundUtilities::buildSnsCanonicalString(json_decode($fx['subConfirmBody'], true, 512, JSON_THROW_ON_ERROR)),
        );

        // Payload parsing parity: raw plain RFC 822, raw multipart RFC 822, header-only, SubscriptionConfirmation
        $parsedPlain = $topicService->parseWebhookPayload([], $fx['snsPlainBody']);
        self::assertIsArray($parsedPlain);
        self::assertSame($ref['parsedPlain'], self::normalizeEmail($parsedPlain));

        $parsedMultipart = $topicService->parseWebhookPayload([], $fx['snsMultipartObj']);
        self::assertIsArray($parsedMultipart);
        self::assertSame($ref['parsedMultipart'], self::normalizeEmail($parsedMultipart));

        $parsedHeaderOnly = $topicService->parseWebhookPayload([], $fx['snsHeaderOnlyBody']);
        self::assertIsArray($parsedHeaderOnly);
        self::assertSame($ref['parsedHeaderOnly'], self::normalizeEmail($parsedHeaderOnly));

        $parsedSubConfirm = $topicService->parseWebhookPayload([], $fx['subConfirmBody']);
        self::assertIsArray($parsedSubConfirm);
        self::assertSame($ref['parsedSubConfirm'], self::normalizeEmail($parsedSubConfirm));

        // Parse error cases
        $parseErrorCases = [
            'invalidJson' => static fn () => $topicService->parseWebhookPayload([], 'not json'),
            'notSns' => static fn () => $topicService->parseWebhookPayload([], (string) json_encode(['foo' => 'bar'])),
            'badMessageJson' => static fn () => $topicService->parseWebhookPayload([], (string) json_encode([
                'Type' => 'Notification',
                'MessageId' => 'sns-bad',
                'TopicArn' => $fx['topicArn'],
                'Message' => 'not-json',
                'Timestamp' => '2024-01-01T00:00:00Z',
                'SignatureVersion' => '1',
                'Signature' => 'x',
                'SigningCertURL' => $fx['allowedCertUrl'],
            ])),
            'missingMail' => static fn () => $topicService->parseWebhookPayload([], (string) json_encode([
                'Type' => 'Notification',
                'MessageId' => 'sns-nomail',
                'TopicArn' => $fx['topicArn'],
                'Message' => (string) json_encode(['notificationType' => 'Received']),
                'Timestamp' => '2024-01-01T00:00:00Z',
                'SignatureVersion' => '1',
                'Signature' => 'x',
                'SigningCertURL' => $fx['allowedCertUrl'],
            ])),
        ];
        foreach ($parseErrorCases as $name => $call) {
            self::assertErrorParity($ref['parseErrors'][$name], self::captureError($call), "ses parseErrors.$name");
        }

        // Reply dispatch parity
        $reply1 = $topicService->replyTo(
            [
                'id' => 'orig-1',
                'from' => 'alice@example.com',
                'to' => ['support@helpdesk.example'],
                'subject' => 'Help',
                'headers' => [],
                'receivedAt' => new DateTimeImmutable('2024-01-01T00:00:00Z'),
                'messageId' => 'orig-1',
                'references' => ['prev-0'],
            ],
            [
                'textBody' => 'We received your request.',
                'htmlBody' => '<p>We received your request.</p>',
                'attachments' => [
                    [
                        'name' => 'note.txt',
                        'contentType' => 'text/plain',
                        'contentBase64' => base64_encode('hello world'),
                        'contentId' => 'cid-1',
                    ],
                ],
            ],
        );
        self::assertSame($ref['reply1'], $reply1);

        $reply2 = $topicService->replyTo(
            [
                'id' => 'o2',
                'from' => 'a@x',
                'to' => ['b@y'],
                'subject' => 'S',
                'headers' => [],
                'receivedAt' => new DateTimeImmutable('2024-01-01T00:00:00Z'),
            ],
            [
                'from' => 'override@desk.example',
                'subject' => 'Override Subj',
                'textBody' => 'hi',
            ],
        );
        self::assertSame($ref['reply2'], $reply2);
        self::assertSame($ref['sentMails'], $sentMails);

        $countBefore = count($sentMails);
        self::assertErrorParity(
            $ref['missingFromReplyError'],
            self::captureError(static fn () => $topicService->replyTo(
                [
                    'id' => 'o3',
                    'from' => 'a@x',
                    'to' => [],
                    'subject' => 'S',
                    'headers' => [],
                    'receivedAt' => new DateTimeImmutable('2024-01-01T00:00:00Z'),
                ],
                ['textBody' => 'hi'],
            )),
            'ses missingFromReplyError',
        );
        self::assertCount($countBefore, $sentMails);
    }
}
