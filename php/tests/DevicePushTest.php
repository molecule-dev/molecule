<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Core\PushNotifications;
use Molecule\Providers\FcmPush;
use Molecule\Providers\FcmPushError;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class DevicePushTest extends TestCase
{
    private string $key;

    /** @return array<string,mixed> */
    private function reference(): array
    {
        $key = openssl_pkey_new(['private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA]);
        self::assertNotFalse($key);
        self::assertTrue(openssl_pkey_export($key, $pem));
        $this->key = $pem;
        $node = new Process(['node', __DIR__.'/published/device-push.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $node->setInput($this->key);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_routing(): void
    {
        $ref = $this->reference();
        $core = new PushNotifications(new Bonds);
        self::assertFalse($core->hasProvider());
        self::assertCount(45, $ref['targets']);
        foreach (['before', 'after'] as $phase) {
            if ($phase === 'after') {
                foreach (['web', 'apn', 'fcm'] as $name) {
                    $driver = new class($name)
                    {
                        public function __construct(private string $platform) {}

                        public function getPublicKey(): string
                        {
                            return $this->platform;
                        }

                        /** @return array<string,mixed> */
                        public function send(mixed $destination, mixed $payload, mixed $options): array
                        {
                            return ['platform' => $this->platform] + compact('destination', 'payload', 'options');
                        }
                    };
                    if ($name === 'web') {
                        $core->setProvider($driver);
                    } else {
                        $core->setNativeProvider($name, $driver);
                    }
                }
            }
            $rows = $core->sendToDevices($ref['targets'], $ref['payload'], $ref['options']);
            self::assertCount(45, $rows);
            foreach ($rows as $i => $row) {
                if (isset($row['error'])) {
                    $row['error'] = $row['error']->getMessage();
                }
                self::assertSame($ref[$phase][$i], $row, "$phase $i");
            }
        }
        self::assertTrue($core->hasNativeProvider('fcm'));
        self::assertTrue($core->hasProvider());
        self::assertSame($ref['publicKey'], $core->fetchPublicKey());
    }

    public function test_fcm(): void
    {
        $ref = $this->reference();
        $responses = new MockHandler;
        foreach ($ref['responses'] as [$status,$body]) {
            $responses->append(new Response($status, ['Content-Type' => 'application/json'], json_encode($body, JSON_THROW_ON_ERROR)));
        }
        $history = [];
        $stack = HandlerStack::create($responses);
        $stack->push(Middleware::history($history));
        $provider = new FcmPush(['serviceAccountJson' => '', 'privateKey' => $this->key, 'clientEmail' => 'service@example.test', 'projectId' => 'project-a', 'tokenUri' => 'https://example.test/token', 'endpointBaseUrl' => 'https://example.test/'], new Client(['handler' => $stack]));
        self::assertTrue(hash_equals($ref['jwt'], $provider->buildServiceAccountJwt($ref['now'])));
        self::assertCount(16, $ref['messages']);
        foreach ($ref['messages'] as $case) {
            self::assertSame($case['expected'], FcmPush::buildFcmMessage('token', $case['payload'], $case['options'], $ref['now']));
        }
        $actual = [];
        foreach (['a', 'b', 'c', 'd', 'e', 'f'] as $token) {
            try {
                $actual[] = $provider->send($token, $ref['payload'], $ref['options']);
            } catch (FcmPushError $e) {
                $actual[] = ['message' => $e->getMessage(), 'statusCode' => $e->statusCode, 'body' => $e->body, 'fcmErrorCode' => $e->fcmErrorCode];
            }
        }
        self::assertSame($ref['sends'], $actual);
        self::assertIsArray($history);
        self::assertCount(8, $history);
        foreach ($history as $i => $entry) {
            $request = $entry['request'];
            $url = (string) $request->getUri();
            if (str_ends_with($url, '/token')) {
                parse_str((string) $request->getBody(), $form);
                self::assertIsString($form['assertion']);
                self::assertSame(3, count(explode('.', $form['assertion'])));
                $body = $form['grant_type'];
            } else {
                $body = json_decode((string) $request->getBody(), true, flags: JSON_THROW_ON_ERROR);
            }
            self::assertSame($ref['calls'][$i], ['url' => $url, 'method' => $request->getMethod(), 'auth' => $request->getHeaderLine('Authorization') ?: null, 'body' => $body]);
        }
    }
}
