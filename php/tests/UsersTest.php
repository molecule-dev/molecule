<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Contracts\Http\Kernel;
use Illuminate\Http\Request;
use Illuminate\Testing\TestResponse;
use Molecule\Bonds;
use Molecule\Core\Jwt;
use Molecule\Devices;
use Molecule\DeviceService;
use Molecule\Providers\JsonWebToken;
use Molecule\Providers\WebCryptoJwt;
use PHPUnit\Framework\Attributes\RunTestsInSeparateProcesses;
use PHPUnit\Framework\TestCase;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Process\Process;

#[RunTestsInSeparateProcesses]
final class UsersTest extends TestCase
{
    private Kernel $kernel;

    protected function setUp(): void
    {
        $_ENV['APP_ENV'] = 'testing';
        $_ENV['CACHE_STORE'] = 'array';
        $_SERVER['DB_DATABASE'] = $_ENV['DB_DATABASE'] = ':memory:';
        $_ENV['JWT_SECRET'] = bin2hex(random_bytes(32));
        $_ENV['JWT_ALGORITHM'] = 'HS256';
        $app = require __DIR__.'/../bootstrap/app.php';
        $this->kernel = $app->make(Kernel::class);
        $this->kernel->bootstrap();
        config(['database.default' => 'sqlite', 'database.connections.sqlite.database' => ':memory:', 'database.connections.sqlite.url' => null]);
        $manager = $app->make('db');
        $manager->purge('sqlite');
        $connection = $manager->connection('sqlite');
        $app->make(Bonds::class)->bond('database', $connection);
        self::assertSame(':memory:', $connection->getDatabaseName());
        require __DIR__.'/../database/schema.php';
    }

    /**
     * @param  array<string,mixed>  $data
     * @param  array<string,string>  $cookies
     * @return TestResponse<Response>
     */
    private function send(string $method, string $path, array $data = [], array $cookies = [], string $origin = 'http://localhost'): TestResponse
    {
        $request = Request::create('/api/users'.$path, $method, [], $cookies, [], ['HTTP_ACCEPT' => 'application/json', 'CONTENT_TYPE' => 'application/json', 'HTTP_ORIGIN' => $origin], json_encode($data, JSON_THROW_ON_ERROR));

        return TestResponse::fromBaseResponse($this->kernel->handle($request), $request);
    }

    /** @param array<mixed> $input
     * @return array<mixed> */
    private function reference(array $input): array
    {
        $node = new Process(['node', __DIR__.'/published/users.mjs']);
        $node->setInput(json_encode($input, JSON_THROW_ON_ERROR))->mustRun();

        return json_decode($node->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_signup_validation_matches_published_handlers(): void
    {
        $samples = [[], ['username' => '!bad'], ['user' => ['password' => 'invalid', 'email' => 'x@y.z']], ['password' => 'tiny'], ['password' => str_repeat('x', 1025)], ['email' => 'bad', 'password' => '12345678']];
        $expected = $this->reference($samples);
        foreach ($samples as $index => $case) {
            $result = $expected[$index];
            self::assertSame(400, $result['statusCode']);
            $this->send('POST', '', $case)->assertStatus($result['statusCode'])->assertExactJson($result['body']);
        }
    }

    public function test_session_and_revocation(): void
    {
        $input = ['email' => 'sam@example.test', 'password' => bin2hex(random_bytes(10))];
        $signup = $this->send('POST', '', $input + ['planKey' => 'paid', 'emailVerified' => true])->assertCreated();
        $id = $signup->json('user.id');
        $token = $signup->json('accessToken');
        $signup->assertHeader('Authorization', 'Bearer '.$token)->assertJsonMissingPath('user.passwordHash')->assertJsonMissingPath('user.planKey')->assertJsonMissingPath('user.emailVerified');
        $cookie = $signup->getCookie('token', false);
        self::assertNotNull($cookie);
        self::assertTrue($cookie->isHttpOnly());
        self::assertSame($token, $cookie->getValue());
        $claims = $this->reference(['token' => $token, 'key' => $_ENV['JWT_SECRET'], 'algorithm' => 'HS256']);
        self::assertSame($id, $claims['userId']);
        $first = ['token' => $token];
        $this->send('GET', '/me', [], $first)->assertOk()->assertHeaderMissing('Authorization')->assertJsonMissingPath('accessToken');
        $second = ['token' => $this->send('POST', '/log-in', $input)->assertOk()->json('accessToken')];
        $this->send('PATCH', '/'.$id, ['name' => 'Forged'], $second, 'https://attacker.invalid')->assertForbidden();
        $this->send('PATCH', '/'.$id.'/password', ['currentPassword' => $input['password'], 'newPassword' => bin2hex(random_bytes(20))], $second)->assertOk();
        $this->send('GET', '/me', [], $first)->assertUnauthorized();
        $this->send('GET', '/me', [], $second)->assertOk();
        $this->send('POST', '/log-in', $input)->assertForbidden();
        $this->send('POST', '/logout', [], $second)->assertOk();
        $this->send('GET', '/me', [], $second)->assertUnauthorized();
    }

    public function test_webcrypto_session(): void
    {
        app(Jwt::class)->setProvider(new WebCryptoJwt($_ENV['JWT_SECRET']));
        $this->test_session_and_revocation();
    }

    public function test_rsa_session_accepted_by_published_jwt(): void
    {
        app(Jwt::class)->setProvider(new JsonWebToken);
        $pair = openssl_pkey_new(['private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA]);
        self::assertNotFalse($pair);
        openssl_pkey_export($pair, $private);
        $details = openssl_pkey_get_details($pair);
        self::assertIsArray($details);
        $_ENV['JWT_PRIVATE_KEY'] = $private;
        $_ENV['JWT_PUBLIC_KEY'] = $details['key'];
        $_ENV['JWT_ALGORITHM'] = 'RS256';
        $signup = $this->send('POST', '', ['username' => 'sam', 'password' => bin2hex(random_bytes(12))])->assertCreated();
        $token = $signup->json('accessToken');
        $claims = $this->reference(['token' => $token, 'key' => $details['key'], 'algorithm' => 'RS256']);
        self::assertSame($signup->json('user.id'), $claims['userId']);
        $this->send('GET', '/me', [], ['token' => $token])->assertOk();
        $this->send('GET', '/me', [], ['token' => 'invalid.'.$token])->assertUnauthorized();
    }

    /** @param array<string,mixed> $data
     * @return TestResponse<Response> */
    private function device(string $method, string $path, string $token, array $data = []): TestResponse
    {
        $request = Request::create('/api/devices'.$path, $method, [], ['token' => $token], [], ['HTTP_ACCEPT' => 'application/json', 'CONTENT_TYPE' => 'application/json'], json_encode((object) $data, JSON_THROW_ON_ERROR));

        return TestResponse::fromBaseResponse($this->kernel->handle($request), $request);
    }

    public function test_devices_and_ownership(): void
    {
        $input = ['email' => 'owner@example.test', 'password' => bin2hex(random_bytes(10))];
        $signup = $this->send('POST', '', $input)->assertCreated();
        $user = $signup->json('user.id');
        $token = $signup->json('accessToken');
        $device = $this->device('GET', '', $token)->assertOk()->json('0.id');
        $second = $this->send('POST', '/log-in', $input)->assertOk()->json('accessToken');
        $other = $this->send('POST', '', ['email' => 'other@example.test', 'password' => $input['password']])->assertCreated()->json('accessToken');
        $rows = $this->device('GET', '', $second)->assertOk()->assertJsonCount(2)->json();
        unset($rows[0]['isCurrent']);
        self::assertNotSame($device, $rows[0]['id']);
        $samples = [
            ['name' => 'Browser', 'userId' => 'other', 'expiresAt' => 0], ['pushPlatform' => 'invalid'], ['name' => null], ['hasPushSubscription' => 1],
            ['pushSubscription' => ['keys' => ['p256dh' => 'x']]], ['pushSubscription' => ['endpoint' => 'https://example.test', 'keys' => ['p256dh' => 'key', 'auth' => 'auth'], 'extra' => 1], 'hasPushSubscription' => true, 'pushPlatform' => 'web'],
            ['pushSubscription' => ['registrationId' => 'token', 'registrationType' => 'FCM']], ['pushSubscription' => ['registrationId' => 'token', 'registrationType' => 'other']], ['pushSubscription' => null, 'hasPushSubscription' => false],
        ];
        $node = new Process(['node', __DIR__.'/published/devices.mjs']);
        $node->setInput(json_encode(compact('samples', 'rows') + ['session' => ['userId' => $user, 'deviceId' => $device]], JSON_THROW_ON_ERROR))->mustRun();
        $expected = json_decode($node->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $this->device('GET', '', $token)->assertOk()->assertExactJson($expected['query']['body']);
        $this->device('GET', '/'.$device, $token)->assertOk()->assertExactJson($expected['read']['body']);
        foreach (['GET', 'PATCH', 'DELETE'] as $method) {
            $this->device($method, '/'.$device, $other)->assertForbidden();
        }
        foreach ($samples as $i => $sample) {
            $want = $expected['updates'][$i];
            $actual = $this->device('PATCH', '/'.$device, $token, $sample)->assertStatus($want['statusCode']);
            if (isset($want['body']['props']['updatedAt'])) {
                self::assertMatchesRegularExpression('/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/', $actual->json('props.updatedAt'));
                $want['body']['props']['updatedAt'] = $actual->json('props.updatedAt');
            }
            $actual->assertExactJson($want['body']);
        }
        $events = [];
        $service = app(DeviceService::class);
        $third = $service->createOrUpdate($user, 'named fixture');
        self::assertNotNull($third);
        self::assertSame($third, $service->createOrUpdate($user, 'named fixture'));
        self::assertTrue($service->exists($third));
        $this->device('PATCH', '/'.$third, $second, ['hasPushSubscription' => true, 'pushPlatform' => 'fcm', 'pushSubscription' => ['registrationId' => 'demo', 'registrationType' => 'FCM']])->assertOk();
        self::assertSame([$third], array_column($service->getWithPushSubscription($user), 'id'));
        $service->delete($third);
        self::assertFalse($service->exists($third));
        $stop = $service->onRevoked(static function (?string $value) use (&$events): void {
            $events[] = $value;
        });
        $this->device('DELETE', '/'.$device, $second)->assertOk()->assertExactJson($expected['del']['body']);
        $stop();
        $service->delete($device);
        self::assertSame($expected['events'], $events);
        $this->send('GET', '/me', [], ['token' => $token])->assertUnauthorized();
        $this->send('GET', '/'.$user, [], ['token' => $second])->assertOk()->assertJsonMissingPath('props.passwordHash');
        $this->send('DELETE', '/'.$user, [], ['token' => $other])->assertForbidden();
        $this->send('DELETE', '/me', [], ['token' => $second])->assertOk()->assertExactJson(['props' => ['id' => $user]]);
        $this->send('GET', '/me', [], ['token' => $second])->assertUnauthorized();
        $this->send('GET', '/me', [], ['token' => $other])->assertOk();
        $push = app(Devices::class);
        foreach ([null, new class
        {
            public function getPublicKey(): null
            {
                return null;
            }
        }, new class
        {
            public function getPublicKey(): string
            {
                return 'key';
            }
        }, new class
        {
            public function getPublicKey(): string
            {
                return 'key';
            }

            public function fetchPublicKey(): string
            {
                return 'hosted';
            }
        }] as $index => $provider) {
            app(Bonds::class)->bond('push-notifications', $provider);
            $result = $push->publicKey();
            self::assertSame($expected['push'][$index]['statusCode'], $result->getStatusCode());
            self::assertSame($expected['push'][$index]['body'], $result->getData(true));
        }
    }
}
