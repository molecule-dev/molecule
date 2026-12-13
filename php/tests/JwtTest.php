<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Core\Jwt;
use Molecule\Core\JwtKeys;
use Molecule\Providers\JsonWebToken;
use Molecule\Providers\WebCryptoJwt;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class JwtTest extends TestCase
{
    /** @var array<string,mixed> */
    private static array $cases;

    /** @param array<string,mixed> $opts
     * @return array{privateKey:string,publicKey:string} */
    private static function pair(array $opts): array
    {
        $resource = openssl_pkey_new($opts);
        if (! $resource || ! openssl_pkey_export($resource, $privateKey) || ! ($details = openssl_pkey_get_details($resource))) {
            throw new RuntimeException('Unable to generate test key.');
        }

        return ['privateKey' => $privateKey, 'publicKey' => $details['key']];
    }

    public static function setUpBeforeClass(): void
    {
        $secret = bin2hex(random_bytes(32));
        $rsa = JwtKeys::generateKeyPairSync();
        $body = ['userId' => 'x', 'iat' => time() - 12];
        $web = new WebCryptoJwt($secret, 120);
        $phpWeb = $web->signAsync($body);
        $samples = [];
        $provider = new JsonWebToken;
        foreach (Jwt::ALGORITHMS as $algorithm) {
            $keys = match (substr($algorithm, 0, 2)) {
                'HS' => ['privateKey' => $secret, 'publicKey' => $secret],
                'ES' => self::pair(['private_key_type' => OPENSSL_KEYTYPE_EC, 'curve_name' => match ($algorithm) {
                    'ES256' => 'prime256v1','ES384' => 'secp384r1',default => 'secp521r1'
                }]),
                default => $rsa
            };
            $token = $provider->sign($body, ['algorithm' => $algorithm, 'audience' => ['client', 'mobile'], 'issuer' => 'fixture', 'subject' => 'user', 'expiresIn' => '2h', 'notBefore' => -1, 'keyid' => 'test', 'jwtid' => 'id-1'], $keys['privateKey']);
            $samples[$algorithm] = $keys + compact('token');
        }
        $node = new Process(['node', __DIR__.'/published/tokens.mjs']);
        $node->setInput(json_encode(compact('samples', 'secret', 'phpWeb', 'body'), JSON_THROW_ON_ERROR));
        if ($node->run() !== 0) {
            throw new RuntimeException('Published JWT reference rejected the fixture.');
        }
        self::$cases = compact('samples', 'secret', 'phpWeb', 'body') + json_decode($node->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_core(): void
    {
        $c = self::$cases;
        $jwt = new Jwt(new Bonds);
        self::assertFalse($jwt->hasProvider());
        $jwt->setProvider(new JsonWebToken);
        self::assertTrue($jwt->hasProvider());
        self::assertSame($c['defaults'], [Jwt::algorithm(), Jwt::expiresTime(), Jwt::refreshTime()]);
        $rsa = $c['samples']['RS256'];
        self::assertSame($c['coreToken'], $jwt->sign($c['body'], [], $rsa['privateKey']));
        self::assertSame($c['corePayload'], $jwt->verify($c['coreToken'], [], $rsa['publicKey']));
        self::assertSame($c['corePayload'], $jwt->decode($c['coreToken']));
    }

    public function test_key_storage(): void
    {
        $path = sys_get_temp_dir().'/keys-'.bin2hex(random_bytes(12));
        JwtKeys::writeKeys($path);
        try {
            $priv = $path.'/jwt_private_key.pem';
            $pub = $path.'/jwt_public_key.pem';
            self::assertSame(0600, fileperms($priv) & 0777);
            $jwt = new Jwt(new Bonds);
            $jwt->setProvider(new JsonWebToken);
            $token = $jwt->sign(['name' => 'demo'], ['algorithm' => 'RS256'], (string) file_get_contents($priv));
            self::assertSame('demo', $jwt->verify($token, ['algorithms' => ['RS256']], (string) file_get_contents($pub))['name']);
            $this->expectException(RuntimeException::class);
            JwtKeys::writeKeys($path);
        } finally {
            unlink($priv);
            unlink($pub);
            rmdir($path);
        }
    }

    private static function error(callable $fn): string
    {
        try {
            $fn();
        } catch (\InvalidArgumentException|\UnexpectedValueException $e) {
            return $e->getMessage();
        }
        self::fail('Invalid input accepted');
    }

    public function test_jsonwebtoken(): void
    {
        $c = self::$cases;
        $p = new JsonWebToken;
        foreach ($c['samples'] as $alg => $sample) {
            $case = $c['signatures'][$alg];
            $opts = ['algorithms' => [$alg], 'issuer' => ['fixture'], 'audience' => 'client', 'subject' => 'user', 'complete' => true];
            self::assertSame($case['expected'], $p->verify($sample['token'], $opts, $sample['publicKey']));
            self::assertSame($case['decoded'], $p->verify($case['signed'], $opts, $sample['publicKey']));
            self::assertSame($case['decoded'], $p->decode($case['signed'], ['complete' => true]));
            self::assertSame($case['expected']['payload'], $case['decoded']['payload']);
            if (in_array(substr($alg, 0, 2), ['HS', 'RS'], true)) {
                self::assertSame($case['signed'], $sample['token']);
            }
        }
        $secret = $c['secret'];
        $invalid = [];
        foreach ([['algorithm' => 'none'], ['algorithm' => 'HS256', 'header' => ['alg' => 'RS256']]] as $opts) {
            $invalid[] = self::error(fn () => $p->sign($c['body'], $opts, $secret));
        }
        foreach ($c['rejected'] as $opts) {
            $invalid[] = self::error(fn () => $p->verify($c['samples']['HS256']['token'], $opts, $secret));
        }
        self::assertSame($c['invalid'], $invalid);
        foreach ([['exp' => time() - 5], ['nbf' => time() + 300]] as $claim) {
            $token = $p->sign($claim, [], $secret);
            self::assertSame(isset($claim['exp']) ? 'jwt expired' : 'jwt not active', self::error(fn () => $p->verify($token, ['ignoreExpiration' => true, 'ignoreNotBefore' => true], $secret)));
        }
        self::assertNull($p->decode('bad'));
    }

    public function test_webcrypto(): void
    {
        $c = self::$cases;
        $jwt = new Jwt(new Bonds);
        $jwt->setProvider(new WebCryptoJwt($c['secret'], 120));
        self::assertSame($c['webClaims'], $jwt->verify($c['phpWeb']));
        $claims = $jwt->verify($c['webToken']);
        self::assertSame('x', $claims['userId']);
        self::assertSame(120, $claims['exp'] - $claims['iat']);
        self::assertSame($claims, $jwt->decode($c['webToken']));
        self::assertNull($jwt->decode('bad'));
        self::assertSame($c['webErrors'], [self::error(fn () => new WebCryptoJwt('bad')), self::error(fn () => new WebCryptoJwt($c['secret'], 0))]);
        self::assertNotEmpty(self::error(fn () => $jwt->verify($c['webToken'].'x')));
    }
}
