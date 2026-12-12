<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Firebase\JWT\JWT;
use Firebase\JWT\Key;
use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Providers\AppleOAuth;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class AppleTest extends TestCase
{
    public function test_apple(): void
    {
        $node = new Process(['node', __DIR__.'/published/apple.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $stack = HandlerStack::create(new MockHandler(array_map(fn ($r) => new Response($r[0], [], json_encode($r[1], JSON_THROW_ON_ERROR)), $ref['replies'])));
        $history = [];
        $stack->push(Middleware::history($history));
        $key = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_EC, 'curve_name' => 'prime256v1']);
        self::assertNotFalse($key);
        self::assertTrue(openssl_pkey_export($key, $pem));
        $details = openssl_pkey_get_details($key);
        self::assertNotFalse($details);
        $provider = new AppleOAuth(new Client(['handler' => $stack]), $ref['config'] + ['PRIVATE_KEY' => str_replace("\n", '\\n', $pem)]);
        self::assertSame($ref['url'], $provider->getAuthorizeUrl($ref['options']));
        foreach ($ref['authorize'] as [$options,$url]) {
            self::assertSame($url, $provider->getAuthorizationUrl($options));
        }
        foreach (['yes', 'unverified', 'missing', 'invalid'] as $i => $code) {
            self::assertEquals($ref['results'][$i], $provider->verify($code, null, $ref['options']['redirectUri']));
        }
        self::assertSame([true, false, false], array_column(array_slice($ref['results'], 0, 3), 'emailVerified'));
        self::assertNull($ref['results'][3]);
        self::assertEquals($ref['refresh'], $provider->refreshAccessToken('refresh'));
        self::assertCount(6, $ref['rejected']);
        foreach ($ref['rejected'] as $token) {
            try {
                $provider->getUserInfo($token);
                self::fail('Invalid Apple ID token accepted');
            } catch (RuntimeException $error) {
                self::assertStringNotContainsString($token, $error->getMessage());
            }
        }
        self::assertIsArray($history);
        self::assertCount(6, $history);
        foreach ($history as $i => $event) {
            $request = $event['request'];
            $expected = $ref['requests'][$i];
            self::assertSame($expected['url'], (string) $request->getUri());
            parse_str((string) $request->getBody(), $data);
            if (isset($expected['claims'])) {
                self::assertIsString($data['client_secret']);
                $claims = (array) JWT::decode($data['client_secret'], new Key($details['key'], 'ES256'));
                $claims['lifetime'] = $claims['exp'] - $claims['iat'];
                unset($claims['exp'],$claims['iat'],$data['client_secret']);
                self::assertEquals($expected['claims'], $claims);
            }
            self::assertSame($expected['body'], http_build_query($data, '', '&'));
            self::assertSame('error', $expected['redirect']);
            self::assertFalse($event['options']['allow_redirects']);
            self::assertSame($expected['timeout'], $event['options']['timeout'] * 1000);
        }
        foreach ([0, -1, 15777001] as $invalid) {
            try {
                $provider->createAppleClientSecret($invalid);
                self::fail('Invalid lifetime accepted');
            } catch (RuntimeException $e) {
                self::assertStringContainsString('lifetimeSeconds', $e->getMessage());
            }
        }
    }
}
