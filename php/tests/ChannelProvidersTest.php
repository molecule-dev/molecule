<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Request;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Core\Channel;
use Molecule\Providers\DiscordChannel;
use Molecule\Providers\MessengerChannel;
use Molecule\Providers\SlackChannel;
use Molecule\Providers\TelegramChannel;
use Molecule\Providers\WhatsAppChannel;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\RequestInterface;
use Psr\Http\Message\ResponseInterface;
use RuntimeException;
use Symfony\Component\Process\Process;
use Throwable;
use TypeError;

final class ChannelProvidersTest extends TestCase
{
    private const string ISO_UTC_PATTERN = '/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/';

    /**
     * @return array<string,mixed>
     */
    private function publishedReference(string $target): array
    {
        $process = new Process(['node', __DIR__.'/published/channel-providers.mjs', $target]);
        $decoded = json_decode($process->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertIsArray($decoded);

        return $decoded;
    }

    /**
     * @param  list<Response|Throwable>  $queue
     * @param  array<array{request: RequestInterface, response: ResponseInterface|null, error: mixed, options: array<mixed>}>  $history
     *
     * @param-out  array<array{request: RequestInterface, response: ResponseInterface|null, error: mixed, options: array<mixed>}>|\ArrayAccess<int, array{request: RequestInterface, response: ResponseInterface|null, error: mixed, options: array<mixed>}>  $history
     */
    private function mockClient(array $queue, array &$history): Client
    {
        $mock = new MockHandler($queue);
        $stack = HandlerStack::create($mock);
        $stack->push(Middleware::history($history));

        return new Client(['handler' => $stack]);
    }

    private function recordedRequest(mixed $history, int $index): RequestInterface
    {
        self::assertTrue(is_array($history) || $history instanceof \ArrayAccess);
        $entry = $history[$index] ?? null;
        self::assertIsArray($entry);
        $request = $entry['request'] ?? null;
        self::assertInstanceOf(RequestInterface::class, $request);

        return $request;
    }

    /**
     * @param  array<string,mixed>  $spec
     */
    private function jsonResponseFromSpec(array $spec): Response
    {
        $status = is_int($spec['status'] ?? null) ? $spec['status'] : 200;
        $body = $spec['body'] ?? new \stdClass;
        if ($body === []) {
            $body = new \stdClass;
        }
        $raw = is_string($spec['raw'] ?? null)
            ? $spec['raw']
            : json_encode($body, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);

        return new Response($status, ['Content-Type' => 'application/json'], $raw);
    }

    /**
     * @return array{type:string,message:string}
     */
    private function captureError(callable $fn): array
    {
        try {
            $fn();
        } catch (Throwable $error) {
            return ['type' => $error::class, 'message' => $error->getMessage()];
        }
        self::fail('Expected an exception to be thrown.');
    }

    /**
     * @param  array<string,mixed>  $expected
     * @param  array<string,mixed>  $actual
     */
    private function assertInboundParity(array $expected, array $actual, bool $exactTimestamp, string $label): void
    {
        self::assertMatchesRegularExpression(self::ISO_UTC_PATTERN, (string) ($actual['receivedAt'] ?? ''), "$label receivedAt format");
        if (! $exactTimestamp) {
            unset($expected['receivedAt'], $actual['receivedAt']);
        }
        self::assertEquals($expected, $actual, $label);
    }

    /**
     * @param  array<string,?string>  $vars
     */
    private function withEnv(array $vars, callable $fn): void
    {
        $prevEnv = [];
        $prevGet = [];
        foreach ($vars as $key => $val) {
            $prevEnv[$key] = array_key_exists($key, $_ENV) ? $_ENV[$key] : null;
            $prevGet[$key] = getenv($key);
            if ($val === null) {
                unset($_ENV[$key]);
                putenv($key);
            } else {
                $_ENV[$key] = $val;
                putenv($key.'='.$val);
            }
        }
        try {
            $fn();
        } finally {
            foreach ($vars as $key => $_) {
                if ($prevEnv[$key] === null) {
                    unset($_ENV[$key]);
                } else {
                    $_ENV[$key] = $prevEnv[$key];
                }
                if ($prevGet[$key] === false) {
                    putenv($key);
                } else {
                    putenv($key.'='.$prevGet[$key]);
                }
            }
        }
    }

    public function test_channel_discord(): void
    {
        $ref = $this->publishedReference('discord');
        $history = [];
        $queue = [];
        foreach ($ref['outboundCases'] as $case) {
            $queue[] = $this->jsonResponseFromSpec($case['response']);
        }
        $queue[] = new Response(401, ['Content-Type' => 'application/json'], json_encode(['message' => 'Unauthorized '.$ref['botToken']], JSON_THROW_ON_ERROR));
        $queue[] = new Response(302, ['Location' => 'https://redirect.test'], '{}');
        $queue[] = new Response(200, ['Content-Type' => 'application/json'], 'not-json');
        $queue[] = new Response(200, ['Content-Type' => 'application/json'], '[1,2]');
        $queue[] = new ConnectException('ECONNREFUSED Bot '.$ref['botToken'], new Request('POST', 'https://discord.test/api/v10/channels/123/messages'));

        $client = $this->mockClient($queue, $history);
        $provider = new DiscordChannel([
            'botToken' => $ref['botToken'],
            'publicKey' => $ref['publicKeyHex'],
            'apiBaseUrl' => 'https://discord.test/api/v10',
        ], $client);

        $channel = new Channel(new Bonds);
        $channel->setProvider('discord', $provider);
        $bonded = $channel->requireProviderByName('discord');
        self::assertInstanceOf(DiscordChannel::class, $bonded);
        self::assertSame($bonded, $channel->getProvider());
        self::assertTrue($channel->hasProvider('discord'));
        self::assertSame($ref['name'], $bonded->name);
        self::assertSame($ref['features'], $bonded->listSupportedFeatures());

        // Outbound HTTP parity
        foreach ($ref['outboundCases'] as $i => $case) {
            $res = $bonded->sendMessage($case['to'], $case['message']);
            $expectedRes = $ref['sendResults'][$i];
            self::assertSame($expectedRes['messageId'], $res['messageId'], "discord send $i id");
            self::assertMatchesRegularExpression(self::ISO_UTC_PATTERN, $res['deliveredAt'], "discord send $i deliveredAt format");
            if (isset($case['response']['body']['timestamp'])) {
                self::assertSame($expectedRes['deliveredAt'], $res['deliveredAt'], "discord send $i deliveredAt");
            }

            $req = $this->recordedRequest($history, $i);
            $expectedCall = $ref['sendCalls'][$i];
            self::assertSame($expectedCall['url'], (string) $req->getUri(), "discord call $i url");
            self::assertSame($expectedCall['method'], $req->getMethod(), "discord call $i method");
            self::assertSame($expectedCall['headers']['Authorization'], $req->getHeaderLine('Authorization'), "discord call $i auth");
            self::assertSame($expectedCall['headers']['Content-Type'], $req->getHeaderLine('Content-Type'), "discord call $i content-type");
            self::assertSame($expectedCall['body'], (string) $req->getBody(), "discord call $i body");
        }

        // Injected REST client parity
        $restCalls = [];
        $restProvider = new DiscordChannel([
            'rest' => new class($restCalls)
            {
                /**
                 * @param  list<array{route:string,body:array<string,mixed>}>  $calls
                 */
                public function __construct(private array &$calls) {}

                /**
                 * @param  array{body:array<string,mixed>}  $options
                 * @return array{id:string,timestamp:string}
                 */
                public function post(string $route, array $options): array
                {
                    $this->calls[] = ['route' => $route, 'body' => $options['body']];

                    return ['id' => 'rest-1', 'timestamp' => '2026-05-02T00:00:00.000Z'];
                }
            },
        ]);
        $restRes = $restProvider->sendMessage('888', ['kind' => 'text', 'text' => 'via rest']);
        self::assertSame($ref['restCalls'], $restCalls);
        self::assertSame($ref['restResult'], $restRes);

        // HTTP / JSON / transport error parity & token redaction
        $errCount = count($ref['httpErrors']);
        for ($i = 0; $i < $errCount; $i++) {
            $actualErr = $this->captureError(static fn () => $bonded->sendMessage('123', ['kind' => 'text', 'text' => 'hi']));
            $expectedErr = $ref['httpErrors'][$i];
            self::assertStringNotContainsString($ref['botToken'], $actualErr['message'], "discord error $i leaked token");
            if ($i === 4) {
                self::assertMatchesRegularExpression('/^Discord channel request failed \([A-Za-z0-9_]+\)\.$/', $actualErr['message']);
            } else {
                self::assertSame($expectedErr['message'], $actualErr['message'], "discord error $i message");
                if ($expectedErr['type'] === 'TypeError') {
                    self::assertSame(TypeError::class, $actualErr['type']);
                }
            }
        }

        // Validation errors
        $emptyToErr = $this->captureError(static fn () => $bonded->sendMessage('', ['kind' => 'text', 'text' => 'hi']));
        self::assertSame($ref['validationErrors']['emptyTo']['message'], $emptyToErr['message']);
        $this->withEnv(['CHANNEL_DISCORD_BOT_TOKEN' => null, 'CHANNEL_DISCORD_PUBLIC_KEY' => null], function () use ($ref): void {
            $missingTokErr = $this->captureError(static fn () => (new DiscordChannel)->sendMessage('123', ['kind' => 'text', 'text' => 'hi']));
            self::assertSame($ref['validationErrors']['missingToken']['message'], $missingTokErr['message']);
            self::assertSame(
                $ref['webhookResults']['noPublicKey'],
                (new DiscordChannel)->verifyWebhookSignature($ref['webhookCases'][0]['headers'], $ref['webhookCases'][0]['body']),
            );
        });

        // Ed25519 webhook signature verification parity
        foreach ($ref['webhookCases'] as $case) {
            self::assertSame(
                $ref['webhookResults'][$case['name']],
                $bonded->verifyWebhookSignature($case['headers'], $case['body']),
                'discord webhook '.$case['name'],
            );
        }
        self::assertSame(
            $ref['webhookResults']['malformedPublicKey'],
            (new DiscordChannel(['publicKey' => 'not-hex']))->verifyWebhookSignature(
                $ref['webhookCases'][0]['headers'],
                $ref['webhookCases'][0]['body'],
            ),
        );

        // Inbound parsing parity
        foreach ($ref['inboundPayloads'] as $name => $payload) {
            $this->assertInboundParity($ref['inboundResults'][$name], $bonded->parseInbound($payload), false, "discord inbound $name");
        }
        self::assertSame($ref['inboundErrors']['nullPayload']['message'], $this->captureError(static fn () => $bonded->parseInbound(null))['message']);
        self::assertSame($ref['inboundErrors']['stringPayload']['message'], $this->captureError(static fn () => $bonded->parseInbound('str'))['message']);
        self::assertSame($ref['inboundErrors']['numberPayload']['message'], $this->captureError(static fn () => $bonded->parseInbound(42))['message']);

        // Env var fallback
        $this->withEnv([
            'CHANNEL_DISCORD_BOT_TOKEN' => 'env-discord-tok',
            'CHANNEL_DISCORD_PUBLIC_KEY' => $ref['publicKeyHex'],
        ], function () use ($ref): void {
            $envHistory = [];
            $envClient = $this->mockClient([
                new Response(200, ['Content-Type' => 'application/json'], '{"id":"env-1","timestamp":"2026-05-01T00:00:00.000Z"}'),
            ], $envHistory);
            $envProvider = new DiscordChannel(['apiBaseUrl' => 'https://discord.test/api/v10'], $envClient);
            $envProvider->sendMessage('C9', ['kind' => 'text', 'text' => 'env']);
            $req = $this->recordedRequest($envHistory, 0);
            self::assertSame($ref['envAuth'], $req->getHeaderLine('Authorization'));
            self::assertSame($ref['envVerify'], $envProvider->verifyWebhookSignature($ref['webhookCases'][0]['headers'], $ref['webhookCases'][0]['body']));
        });
    }

    public function test_channel_messenger(): void
    {
        $ref = $this->publishedReference('messenger');
        $history = [];
        $queue = [];
        foreach ($ref['outboundCases'] as $case) {
            $queue[] = $this->jsonResponseFromSpec($case['response']);
        }
        $queue[] = new Response(400, ['Content-Type' => 'application/json'], json_encode(['error' => ['message' => 'Invalid token '.$ref['token'], 'code' => 190]], JSON_THROW_ON_ERROR));
        $queue[] = new Response(200, ['Content-Type' => 'application/json'], '{"error":{"message":"rejected"}}');
        $queue[] = new Response(200, ['Content-Type' => 'application/json'], '{broken');
        $queue[] = new Response(200, ['Content-Type' => 'application/json'], '[]');
        $queue[] = new ConnectException('ENOTFOUND graph.facebook.com?access_token='.$ref['token'], new Request('POST', 'https://graph.test/v21.0/me/messages'));

        $client = $this->mockClient($queue, $history);
        $provider = new MessengerChannel([
            'pageAccessToken' => $ref['token'],
            'appSecret' => $ref['appSecret'],
            'apiBaseUrl' => 'https://graph.test/',
            'apiVersion' => 'v21.0',
            'defaultMessagingType' => 'UPDATE',
        ], $client);

        $channel = new Channel(new Bonds);
        $channel->setProvider('messenger', $provider);
        $bonded = $channel->requireProviderByName('messenger');
        self::assertInstanceOf(MessengerChannel::class, $bonded);
        self::assertSame($ref['name'], $bonded->name);
        self::assertSame($ref['features'], $bonded->listSupportedFeatures());

        // Outbound HTTP parity
        foreach ($ref['outboundCases'] as $i => $case) {
            $res = $bonded->sendMessage($case['to'], $case['message']);
            self::assertSame($ref['sendResults'][$i]['messageId'], $res['messageId'], "messenger send $i id");
            self::assertMatchesRegularExpression(self::ISO_UTC_PATTERN, $res['deliveredAt'], "messenger send $i deliveredAt");

            $req = $this->recordedRequest($history, $i);
            $expectedCall = $ref['sendCalls'][$i];
            self::assertSame($expectedCall['url'], (string) $req->getUri(), "messenger call $i url");
            self::assertSame($expectedCall['method'], $req->getMethod(), "messenger call $i method");
            self::assertSame($expectedCall['headers']['Content-Type'], $req->getHeaderLine('Content-Type'), "messenger call $i content-type");
            self::assertSame($expectedCall['body'], (string) $req->getBody(), "messenger call $i body");
        }

        // HTTP / JSON / envelope / transport errors & redaction
        $errCount = count($ref['httpErrors']);
        for ($i = 0; $i < $errCount; $i++) {
            $actualErr = $this->captureError(static fn () => $bonded->sendMessage('psid-1', ['kind' => 'text', 'text' => 'hi']));
            $expectedErr = $ref['httpErrors'][$i];
            self::assertStringNotContainsString($ref['token'], $actualErr['message'], "messenger error $i leaked token");
            if ($i === 4) {
                self::assertMatchesRegularExpression('/^Messenger channel request failed \([A-Za-z0-9_]+\)\.$/', $actualErr['message']);
            } else {
                self::assertSame($expectedErr['message'], $actualErr['message'], "messenger error $i message");
                if ($expectedErr['type'] === 'TypeError') {
                    self::assertSame(TypeError::class, $actualErr['type']);
                }
            }
        }

        // Validation errors
        self::assertSame($ref['validationErrors']['emptyTo']['message'], $this->captureError(static fn () => $bonded->sendMessage('', ['kind' => 'text', 'text' => 'hi']))['message']);
        $this->withEnv(['CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN' => null, 'CHANNEL_MESSENGER_APP_SECRET' => null], function () use ($ref): void {
            self::assertSame($ref['validationErrors']['missingToken']['message'], $this->captureError(static fn () => (new MessengerChannel)->sendMessage('psid-1', ['kind' => 'text', 'text' => 'hi']))['message']);
            self::assertSame(
                $ref['webhookResults']['noSecret'],
                (new MessengerChannel(['pageAccessToken' => $ref['token']]))->verifyWebhookSignature($ref['webhookCases'][0]['headers'], $ref['webhookCases'][0]['body']),
            );
        });

        // HMAC-SHA256 webhook verification parity
        foreach ($ref['webhookCases'] as $case) {
            self::assertSame(
                $ref['webhookResults'][$case['name']],
                $bonded->verifyWebhookSignature($case['headers'], $case['body']),
                'messenger webhook '.$case['name'],
            );
        }

        // Inbound parsing parity
        foreach ($ref['inboundPayloads'] as $name => $payload) {
            $this->assertInboundParity($ref['inboundResults'][$name], $bonded->parseInbound($payload), true, "messenger inbound $name");
        }
        self::assertSame($ref['inboundErrors']['nullPayload']['message'], $this->captureError(static fn () => $bonded->parseInbound(null))['message']);
        self::assertSame($ref['inboundErrors']['stringPayload']['message'], $this->captureError(static fn () => $bonded->parseInbound('hi'))['message']);
        self::assertSame($ref['inboundErrors']['arrayPayload']['message'], $this->captureError(static fn () => $bonded->parseInbound([]))['message']);
        self::assertSame($ref['inboundErrors']['noEntry']['message'], $this->captureError(static fn () => $bonded->parseInbound(['object' => 'page', 'entry' => []]))['message']);
        self::assertSame($ref['inboundErrors']['noMessaging']['message'], $this->captureError(static fn () => $bonded->parseInbound(['object' => 'page', 'entry' => [['id' => 'p1']]]))['message']);
        self::assertSame($ref['inboundErrors']['unknownVariant']['message'], $this->captureError(static fn () => $bonded->parseInbound(['object' => 'page', 'entry' => [['messaging' => [['sender' => ['id' => 'a']]]]]]))['message']);

        // Env var fallback (including default v22.0 & RESPONSE)
        $this->withEnv([
            'CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN' => 'EAA_ENV_TOKEN',
            'CHANNEL_MESSENGER_APP_SECRET' => $ref['appSecret'],
        ], function () use ($ref): void {
            $envHistory = [];
            $envClient = $this->mockClient([
                new Response(200, ['Content-Type' => 'application/json'], '{"message_id":"mid.env"}'),
            ], $envHistory);
            $envProvider = new MessengerChannel(['apiBaseUrl' => 'https://graph.test'], $envClient);
            $envProvider->sendMessage('psid-env', ['kind' => 'text', 'text' => 'env']);
            $req = $this->recordedRequest($envHistory, 0);
            self::assertSame($ref['envUrl'], (string) $req->getUri());
            self::assertSame($ref['envBody'], json_decode((string) $req->getBody(), true, flags: JSON_THROW_ON_ERROR));
            self::assertSame($ref['envVerify'], $envProvider->verifyWebhookSignature($ref['webhookCases'][0]['headers'], $ref['webhookCases'][0]['body']));
        });
    }

    public function test_channel_slack(): void
    {
        $ref = $this->publishedReference('slack');
        $history = [];
        $queue = [];
        foreach ($ref['outboundCases'] as $case) {
            $queue[] = new Response(200, ['Content-Type' => 'application/json'], json_encode($case['response'], JSON_THROW_ON_ERROR));
        }
        $queue[] = new Response(200, ['Content-Type' => 'application/json'], '{"ok":false,"error":"channel_not_found"}');
        $queue[] = new Response(200, ['Content-Type' => 'application/json'], '{"ok":true}');
        $queue[] = new Response(429, ['Content-Type' => 'text/plain'], 'rate limited');
        $queue[] = new Response(500, ['Content-Type' => 'text/plain'], 'boom');
        $queue[] = new ConnectException('ECONNREFUSED '.$ref['botToken'], new Request('POST', 'https://slack.test/api/chat.postMessage'));

        $client = $this->mockClient($queue, $history);
        $nowSeconds = (int) $ref['nowSeconds'];
        $provider = new SlackChannel([
            'botToken' => $ref['botToken'],
            'signingSecret' => $ref['signingSecret'],
            'apiBaseUrl' => 'https://slack.test/api/',
            'clock' => static fn (): int => $nowSeconds,
        ], $client);

        $channel = new Channel(new Bonds);
        $channel->setProvider('slack', $provider);
        $bonded = $channel->requireProviderByName('slack');
        self::assertInstanceOf(SlackChannel::class, $bonded);
        self::assertSame($ref['name'], $bonded->name);
        self::assertSame($ref['features'], $bonded->listSupportedFeatures());

        // Outbound HTTP + chat.postMessage args parity
        foreach ($ref['outboundCases'] as $i => $case) {
            $res = $bonded->sendMessage($case['to'], $case['message']);
            self::assertSame($ref['sendResults'][$i], $res, "slack send $i result");

            $req = $this->recordedRequest($history, $i);
            self::assertSame('https://slack.test/api/chat.postMessage', (string) $req->getUri());
            self::assertSame('POST', $req->getMethod());
            self::assertSame('Bearer '.$ref['botToken'], $req->getHeaderLine('Authorization'));
            self::assertSame('application/json; charset=utf-8', $req->getHeaderLine('Content-Type'));
            $sentBody = json_decode((string) $req->getBody(), true, flags: JSON_THROW_ON_ERROR);
            self::assertSame($ref['capturedArgs'][$i], $sentBody, "slack call $i args");
        }

        // Injected webClient parity (including platform & rate-limit error mapping)
        $stubCalls = [];
        $stubProvider = new SlackChannel([
            'webClient' => static function (array $args) use (&$stubCalls): array {
                $stubCalls[] = $args;

                return ['ok' => true, 'ts' => '1700000000.123456'];
            },
        ]);
        $stubRes = $stubProvider->sendMessage('C123', ['kind' => 'text', 'text' => 'hello slack']);
        self::assertSame($ref['capturedArgs'][0], $stubCalls[0]);
        self::assertSame($ref['sendResults'][0], $stubRes);

        $rateLimitedStub = new SlackChannel([
            'webClient' => static function (): never {
                $err = new class('rate limited') extends RuntimeException
                {
                    public string $slackCode = 'slack_webapi_rate_limited_error';
                };
                throw $err;
            },
        ]);
        self::assertSame($ref['realErrors']['http429']['message'], $this->captureError(static fn () => $rateLimitedStub->sendMessage('C1', ['kind' => 'text', 'text' => 'hi']))['message']);

        // Real @slack/web-api error mapping parity over HTTP
        $this->withEnv(['SLACK_BOT_TOKEN' => null, 'SLACK_SIGNING_SECRET' => null], function () use ($ref): void {
            self::assertSame($ref['realErrors']['missingToken']['message'], $this->captureError(static fn () => (new SlackChannel)->sendMessage('C1', ['kind' => 'text', 'text' => 'hi']))['message']);
            self::assertSame(
                $ref['webhookResults']['noSecret'],
                (new SlackChannel)->verifyWebhookSignature($ref['webhookCases'][0]['headers'], $ref['webhookCases'][0]['body']),
            );
        });
        foreach (['okFalse', 'missingTs', 'http429', 'http500', 'network'] as $errKey) {
            $actualErr = $this->captureError(static fn () => $bonded->sendMessage('C1', ['kind' => 'text', 'text' => 'hi']));
            self::assertStringNotContainsString($ref['botToken'], $actualErr['message'], "slack error $errKey leaked token");
            if ($errKey === 'network') {
                self::assertMatchesRegularExpression('/^Slack channel request failed \([A-Za-z0-9_]+\)\.$/', $actualErr['message']);
            } else {
                self::assertSame($ref['realErrors'][$errKey]['message'], $actualErr['message'], "slack error $errKey");
            }
        }

        // Slack v0 HMAC-SHA256 + timestamp replay window parity
        foreach ($ref['webhookCases'] as $case) {
            self::assertSame(
                $ref['webhookResults'][$case['name']],
                $bonded->verifyWebhookSignature($case['headers'], $case['body']),
                'slack webhook '.$case['name'],
            );
        }
        $tightProvider = new SlackChannel([
            'signingSecret' => $ref['signingSecret'],
            'signatureToleranceSeconds' => 60,
            'clock' => static fn (): int => $nowSeconds,
        ]);
        self::assertSame(
            $ref['webhookResults']['customTolerance'],
            $tightProvider->verifyWebhookSignature($ref['tightCase']['headers'], $ref['tightCase']['body']),
        );

        // Inbound parsing parity
        foreach ($ref['inboundPayloads'] as $name => $payload) {
            $exactTs = in_array($name, ['messageEvent', 'appMentionThread', 'missingUser'], true);
            $this->assertInboundParity($ref['inboundResults'][$name], $bonded->parseInbound($payload), $exactTs, "slack inbound $name");
        }
        self::assertSame($ref['inboundErrors']['nullPayload']['message'], $this->captureError(static fn () => $bonded->parseInbound(null))['message']);
        self::assertSame($ref['inboundErrors']['numberPayload']['message'], $this->captureError(static fn () => $bonded->parseInbound(42))['message']);
        self::assertSame($ref['inboundErrors']['unrecognised']['message'], $this->captureError(static fn () => $bonded->parseInbound(['unrelated' => 'thing']))['message']);

        // Env var fallback
        $this->withEnv(['SLACK_SIGNING_SECRET' => $ref['signingSecret']], function () use ($ref, $nowSeconds): void {
            $envProvider = new SlackChannel(['clock' => static fn (): int => $nowSeconds]);
            self::assertSame($ref['envVerify'], $envProvider->verifyWebhookSignature($ref['webhookCases'][0]['headers'], $ref['webhookCases'][0]['body']));
        });
    }

    public function test_channel_telegram(): void
    {
        $ref = $this->publishedReference('telegram');
        $history = [];
        $queue = [];
        foreach ($ref['outboundCases'] as $case) {
            $queue[] = $this->jsonResponseFromSpec($case['response']);
        }
        $queue[] = new Response(400, ['Content-Type' => 'application/json'], json_encode(['ok' => false, 'description' => 'Bad bot '.$ref['botToken']], JSON_THROW_ON_ERROR));
        $queue[] = new Response(200, ['Content-Type' => 'application/json'], '{"ok":false,"description":"chat not found"}');
        $queue[] = new Response(200, ['Content-Type' => 'application/json'], '<<<bad');
        $queue[] = new Response(200, ['Content-Type' => 'application/json'], '[1]');
        $queue[] = new ConnectException('ENOTFOUND /bot'.$ref['botToken'].'/sendMessage', new Request('POST', 'https://tg.test/bot/sendMessage'));

        $client = $this->mockClient($queue, $history);
        $provider = new TelegramChannel([
            'botToken' => $ref['botToken'],
            'webhookSecret' => $ref['webhookSecret'],
            'apiBaseUrl' => 'https://tg.test/',
        ], $client);

        $channel = new Channel(new Bonds);
        $channel->setProvider('telegram', $provider);
        $bonded = $channel->requireProviderByName('telegram');
        self::assertInstanceOf(TelegramChannel::class, $bonded);
        self::assertSame($ref['name'], $bonded->name);
        self::assertSame($ref['features'], $bonded->listSupportedFeatures());

        // Outbound HTTP parity
        foreach ($ref['outboundCases'] as $i => $case) {
            $res = $bonded->sendMessage($case['to'], $case['message']);
            self::assertSame($ref['sendResults'][$i]['messageId'], $res['messageId'], "telegram send $i id");
            self::assertMatchesRegularExpression(self::ISO_UTC_PATTERN, $res['deliveredAt'], "telegram send $i deliveredAt format");
            if (isset($case['response']['body']['result']['date'])) {
                self::assertSame($ref['sendResults'][$i]['deliveredAt'], $res['deliveredAt'], "telegram send $i deliveredAt");
            }

            $req = $this->recordedRequest($history, $i);
            $expectedCall = $ref['sendCalls'][$i];
            self::assertSame($expectedCall['url'], (string) $req->getUri(), "telegram call $i url");
            self::assertSame($expectedCall['method'], $req->getMethod(), "telegram call $i method");
            self::assertSame($expectedCall['headers']['Content-Type'], $req->getHeaderLine('Content-Type'), "telegram call $i content-type");
            self::assertSame($expectedCall['body'], (string) $req->getBody(), "telegram call $i body");
        }

        // MarkdownV2 parse mode parity
        $mdHistory = [];
        $mdClient = $this->mockClient([
            new Response(200, ['Content-Type' => 'application/json'], '{"ok":true,"result":{"message_id":48,"date":1700000005}}'),
        ], $mdHistory);
        $mdProvider = new TelegramChannel(['botToken' => $ref['botToken'], 'defaultParseMode' => 'MarkdownV2', 'apiBaseUrl' => 'https://tg.test'], $mdClient);
        $mdProvider->sendMessage('100', ['kind' => 'text', 'text' => '*bold*']);
        $mdReq = $this->recordedRequest($mdHistory, 0);
        self::assertSame($ref['mdBody'], json_decode((string) $mdReq->getBody(), true, flags: JSON_THROW_ON_ERROR));

        // HTTP / envelope / JSON / transport errors & redaction
        $errCount = count($ref['httpErrors']);
        for ($i = 0; $i < $errCount; $i++) {
            $actualErr = $this->captureError(static fn () => $bonded->sendMessage('100', ['kind' => 'text', 'text' => 'x']));
            $expectedErr = $ref['httpErrors'][$i];
            self::assertStringNotContainsString($ref['botToken'], $actualErr['message'], "telegram error $i leaked token");
            if ($i === 4) {
                self::assertMatchesRegularExpression('/^Telegram channel request failed \([A-Za-z0-9_]+\)\.$/', $actualErr['message']);
            } else {
                self::assertSame($expectedErr['message'], $actualErr['message'], "telegram error $i message");
                if ($expectedErr['type'] === 'TypeError') {
                    self::assertSame(TypeError::class, $actualErr['type']);
                }
            }
        }

        // Validation errors & unconfigured secret
        $this->withEnv(['CHANNEL_TELEGRAM_BOT_TOKEN' => null, 'CHANNEL_TELEGRAM_WEBHOOK_SECRET' => null], function () use ($ref): void {
            self::assertSame($ref['validationErrors']['missingToken']['message'], $this->captureError(static fn () => (new TelegramChannel)->sendMessage('100', ['kind' => 'text', 'text' => 'x']))['message']);
            self::assertSame(
                $ref['webhookResults']['noSecret'],
                (new TelegramChannel(['botToken' => $ref['botToken']]))->verifyWebhookSignature($ref['webhookCases'][0]['headers'], $ref['webhookCases'][0]['body']),
            );
        });

        // Secret-token header verification parity
        foreach ($ref['webhookCases'] as $case) {
            self::assertSame(
                $ref['webhookResults'][$case['name']],
                $bonded->verifyWebhookSignature($case['headers'], $case['body']),
                'telegram webhook '.$case['name'],
            );
        }

        // Inbound parsing parity
        foreach ($ref['inboundPayloads'] as $name => $payload) {
            $exactTs = ! in_array($name, ['callbackQuery', 'inlineQuery'], true);
            $this->assertInboundParity($ref['inboundResults'][$name], $bonded->parseInbound($payload), $exactTs, "telegram inbound $name");
        }
        self::assertSame($ref['inboundErrors']['nullPayload']['message'], $this->captureError(static fn () => $bonded->parseInbound(null))['message']);
        self::assertSame($ref['inboundErrors']['stringPayload']['message'], $this->captureError(static fn () => $bonded->parseInbound('hi'))['message']);
        self::assertSame($ref['inboundErrors']['arrayPayload']['message'], $this->captureError(static fn () => $bonded->parseInbound([]))['message']);
        self::assertSame($ref['inboundErrors']['unsupportedVariant']['message'], $this->captureError(static fn () => $bonded->parseInbound(['update_id' => 1]))['message']);
        $senderErr = $this->captureError(static fn () => $bonded->parseInbound(['message' => ['chat' => [], 'text' => 'hello']]));
        self::assertSame(TypeError::class, $senderErr['type']);
        self::assertSame($ref['inboundErrors']['missingSenderId']['message'], $senderErr['message']);

        // Env var fallback
        $this->withEnv([
            'CHANNEL_TELEGRAM_BOT_TOKEN' => '999:ENV_TG_TOK',
            'CHANNEL_TELEGRAM_WEBHOOK_SECRET' => $ref['webhookSecret'],
        ], function () use ($ref): void {
            $envHistory = [];
            $envClient = $this->mockClient([
                new Response(200, ['Content-Type' => 'application/json'], '{"ok":true,"result":{"message_id":9}}'),
            ], $envHistory);
            $envProvider = new TelegramChannel(['apiBaseUrl' => 'https://tg.test'], $envClient);
            $envProvider->sendMessage('100', ['kind' => 'text', 'text' => 'env']);
            $req = $this->recordedRequest($envHistory, 0);
            self::assertSame($ref['envUrl'], (string) $req->getUri());
            self::assertSame($ref['envVerify'], $envProvider->verifyWebhookSignature($ref['webhookCases'][0]['headers'], $ref['webhookCases'][0]['body']));
        });
    }

    public function test_channel_whatsapp(): void
    {
        $ref = $this->publishedReference('whatsapp');
        $history = [];
        $queue = [];
        foreach ($ref['outboundCases'] as $case) {
            $queue[] = $this->jsonResponseFromSpec($case['response']);
        }
        $queue[] = new Response(401, ['Content-Type' => 'application/json'], json_encode(['error' => ['message' => 'Bad token '.$ref['accessToken'], 'code' => 401]], JSON_THROW_ON_ERROR));
        $queue[] = new Response(200, ['Content-Type' => 'application/json'], '{"messaging_product":"whatsapp","messages":[]}');
        $queue[] = new Response(200, ['Content-Type' => 'application/json'], 'not-json');
        $queue[] = new Response(200, ['Content-Type' => 'application/json'], '123');
        $queue[] = new ConnectException('fetch failed reaching graph.facebook.com (token='.$ref['accessToken'].')', new Request('POST', 'https://wa.test/v23.0/1234567890/messages'));

        $client = $this->mockClient($queue, $history);
        $provider = new WhatsAppChannel([
            'accessToken' => $ref['accessToken'],
            'phoneNumberId' => $ref['phoneNumberId'],
            'appSecret' => $ref['appSecret'],
            'apiBaseUrl' => 'https://wa.test/',
            'apiVersion' => 'v23.0',
        ], $client);

        $channel = new Channel(new Bonds);
        $channel->setProvider('whatsapp', $provider);
        $bonded = $channel->requireProviderByName('whatsapp');
        self::assertInstanceOf(WhatsAppChannel::class, $bonded);
        self::assertSame($ref['name'], $bonded->name);
        self::assertSame($ref['features'], $bonded->listSupportedFeatures());

        // Outbound HTTP parity
        foreach ($ref['outboundCases'] as $i => $case) {
            $res = $bonded->sendMessage($case['to'], $case['message']);
            self::assertSame($ref['sendResults'][$i]['messageId'], $res['messageId'], "whatsapp send $i id");
            self::assertMatchesRegularExpression(self::ISO_UTC_PATTERN, $res['deliveredAt'], "whatsapp send $i deliveredAt");

            $req = $this->recordedRequest($history, $i);
            $expectedCall = $ref['sendCalls'][$i];
            self::assertSame($expectedCall['url'], (string) $req->getUri(), "whatsapp call $i url");
            self::assertSame($expectedCall['method'], $req->getMethod(), "whatsapp call $i method");
            self::assertSame($expectedCall['headers']['Authorization'], $req->getHeaderLine('Authorization'), "whatsapp call $i auth");
            self::assertSame($expectedCall['headers']['Content-Type'], $req->getHeaderLine('Content-Type'), "whatsapp call $i content-type");
            self::assertSame($expectedCall['body'], (string) $req->getBody(), "whatsapp call $i body");
        }

        // HTTP / missing message id / JSON / transport errors & redaction
        $errCount = count($ref['httpErrors']);
        for ($i = 0; $i < $errCount; $i++) {
            $actualErr = $this->captureError(static fn () => $bonded->sendMessage('15551234567', ['kind' => 'text', 'text' => 'x']));
            $expectedErr = $ref['httpErrors'][$i];
            self::assertStringNotContainsString($ref['accessToken'], $actualErr['message'], "whatsapp error $i leaked token");
            if ($i === 4) {
                self::assertMatchesRegularExpression('/^WhatsApp channel request failed \([A-Za-z0-9_]+\)\.$/', $actualErr['message']);
            } else {
                self::assertSame($expectedErr['message'], $actualErr['message'], "whatsapp error $i message");
                if ($expectedErr['type'] === 'TypeError') {
                    self::assertSame(TypeError::class, $actualErr['type']);
                }
            }
        }

        // Validation errors & unconfigured secret
        $this->withEnv([
            'CHANNEL_WHATSAPP_ACCESS_TOKEN' => null,
            'CHANNEL_WHATSAPP_PHONE_NUMBER_ID' => null,
            'CHANNEL_WHATSAPP_APP_SECRET' => null,
        ], function () use ($ref): void {
            self::assertSame($ref['validationErrors']['missingToken']['message'], $this->captureError(static fn () => (new WhatsAppChannel(['phoneNumberId' => $ref['phoneNumberId']]))->sendMessage('15551234567', ['kind' => 'text', 'text' => 'x']))['message']);
            self::assertSame($ref['validationErrors']['missingPhoneId']['message'], $this->captureError(static fn () => (new WhatsAppChannel(['accessToken' => $ref['accessToken']]))->sendMessage('15551234567', ['kind' => 'text', 'text' => 'x']))['message']);
            self::assertSame(
                $ref['webhookResults']['noSecret'],
                (new WhatsAppChannel(['accessToken' => $ref['accessToken'], 'phoneNumberId' => $ref['phoneNumberId']]))->verifyWebhookSignature($ref['webhookCases'][0]['headers'], $ref['webhookCases'][0]['body']),
            );
        });

        // HMAC-SHA256 webhook verification parity
        foreach ($ref['webhookCases'] as $case) {
            self::assertSame(
                $ref['webhookResults'][$case['name']],
                $bonded->verifyWebhookSignature($case['headers'], $case['body']),
                'whatsapp webhook '.$case['name'],
            );
        }

        // Inbound parsing parity
        foreach ($ref['inboundPayloads'] as $name => $payload) {
            $exactTs = $name !== 'statusUpdate';
            $this->assertInboundParity($ref['inboundResults'][$name], $bonded->parseInbound($payload), $exactTs, "whatsapp inbound $name");
        }
        self::assertSame($ref['inboundErrors']['nullPayload']['message'], $this->captureError(static fn () => $bonded->parseInbound(null))['message']);
        self::assertSame($ref['inboundErrors']['stringPayload']['message'], $this->captureError(static fn () => $bonded->parseInbound('hi'))['message']);
        self::assertSame($ref['inboundErrors']['arrayPayload']['message'], $this->captureError(static fn () => $bonded->parseInbound([]))['message']);
        self::assertSame($ref['inboundErrors']['unsupported']['message'], $this->captureError(static fn () => $bonded->parseInbound(['object' => 'whatsapp_business_account']))['message']);

        // Env var fallback (including default v22.0)
        $this->withEnv([
            'CHANNEL_WHATSAPP_ACCESS_TOKEN' => 'EAA_WA_ENV',
            'CHANNEL_WHATSAPP_PHONE_NUMBER_ID' => '99999',
            'CHANNEL_WHATSAPP_APP_SECRET' => $ref['appSecret'],
        ], function () use ($ref): void {
            $envHistory = [];
            $envClient = $this->mockClient([
                new Response(200, ['Content-Type' => 'application/json'], '{"messages":[{"id":"wamid.env"}]}'),
            ], $envHistory);
            $envProvider = new WhatsAppChannel(['apiBaseUrl' => 'https://wa.test'], $envClient);
            $envProvider->sendMessage('15551234567', ['kind' => 'text', 'text' => 'env']);
            $req = $this->recordedRequest($envHistory, 0);
            self::assertSame($ref['envUrl'], (string) $req->getUri());
            self::assertSame($ref['envAuth'], $req->getHeaderLine('Authorization'));
            self::assertSame($ref['envVerify'], $envProvider->verifyWebhookSignature($ref['webhookCases'][0]['headers'], $ref['webhookCases'][0]['body']));
        });
    }
}
