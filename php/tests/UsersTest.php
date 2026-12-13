<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Contracts\Http\Kernel;
use Illuminate\Database\QueryException;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Illuminate\Testing\TestResponse;
use Molecule\Bonds;
use Molecule\CommentResourceAccessError;
use Molecule\Comments;
use Molecule\Contracts\EmailTransport;
use Molecule\Core\FeatureFlags;
use Molecule\Core\Jwt;
use Molecule\Core\NotificationCenter;
use Molecule\Devices;
use Molecule\DeviceService;
use Molecule\Middleware\CookieParser;
use Molecule\Middleware\Cors;
use Molecule\Middleware\ExpressCookies;
use Molecule\Middleware\HonoCors;
use Molecule\Providers\JsonWebToken;
use Molecule\Providers\MemoryRateLimit;
use Molecule\Providers\Totp;
use Molecule\Providers\WebCryptoJwt;
use Molecule\Session;
use Molecule\TopicPreferences;
use Molecule\Users;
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
    private function send(string $method, string $path, array $data = [], array $cookies = [], string $origin = 'http://localhost', bool $signed = false): TestResponse
    {
        $request = Request::create('/api/users'.$path, $method, [], $cookies, [], ['HTTP_ACCEPT' => 'application/json', 'CONTENT_TYPE' => 'application/json', 'HTTP_ORIGIN' => $origin, 'HTTP_X_FIXTURE' => $signed ? 'verified' : ''], json_encode($data, JSON_THROW_ON_ERROR));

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

    public function test_session_sources_against_published_middleware(): void
    {
        $account = ['email' => 'schemes@example.test', 'password' => bin2hex(random_bytes(16))];
        $signup = $this->send('POST', '', $account)->assertCreated();
        $token = $signup->json('accessToken');
        $secret = env('JWT_SECRET');
        $node = new Process(['node', __DIR__.'/published/auth-schemes.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $node->setInput(json_encode(compact('token', 'secret'), JSON_THROW_ON_ERROR))->mustRun();
        $cases = json_decode($node->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(24, $cases);
        foreach ($cases as $case) {
            $_ENV['AUTH_SCHEME'] = $_SERVER['AUTH_SCHEME'] = $case['scheme'];
            $label = $case['label'];
            $header = match ($label) {
                'malformed' => 'Bearer invalid','cookie' => '',default => $label.'   '.$token
            };
            $request = Request::create('/api/users/me', 'GET', [], ['token' => $token], [], ['HTTP_AUTHORIZATION' => $header, 'HTTP_ACCEPT' => 'application/json']);
            $response = TestResponse::fromBaseResponse($this->kernel->handle($request), $request);
            $response->assertStatus($case['active'] ? 200 : 401);
            if ($case['echo']) {
                $response->assertJsonPath('accessToken', $token);
            } else {
                $response->assertJsonMissingPath('accessToken');
            }
        }
        $_ENV['AUTH_SCHEME'] = $_SERVER['AUTH_SCHEME'] = 'Token';
        $result = $this->send('POST', '/log-in', $account)->assertOk()->assertCookieMissing('token')->assertCookieMissing('sessionId')->assertCookieMissing('mol_auth');
        $result->assertHeader('Authorization', 'Token '.$result->json('accessToken'));
        $_ENV['AUTH_SCHEME'] = $_SERVER['AUTH_SCHEME'] = 'Bearer';
        $request = Request::create('/api/users/logout', 'POST', [], ['token' => $token], [], ['HTTP_SEC_FETCH_SITE' => 'cross-site', 'HTTP_ACCEPT' => 'application/json']);
        TestResponse::fromBaseResponse($this->kernel->handle($request), $request)->assertUnauthorized();
        $this->send('GET', '/me', [], ['token' => $token])->assertOk()->assertJsonMissingPath('accessToken');
    }

    public function test_session_sources_refresh_only_active_devices(): void
    {
        $this->assertSessionRefresh();
    }

    public function test_session_sources_refresh_with_webcrypto(): void
    {
        app(Bonds::class)->bond('jwt', new WebCryptoJwt(env('JWT_SECRET')));
        $this->assertSessionRefresh();
    }

    private function assertSessionRefresh(): void
    {
        $signup = $this->send('POST', '', ['email' => 'refresh@example.test', 'password' => bin2hex(random_bytes(16))])->assertCreated();
        $jwt = app(Jwt::class);
        $claims = $jwt->verify($signup->json('accessToken'), [], env('JWT_SECRET'));
        $this->send('GET', '/me', [], ['token' => $signup->json('accessToken')])->assertOk()->assertHeaderMissing('Authorization')->assertCookieMissing('token');
        $claims['iat'] = time() - 1900;
        $claims['nbf'] = time() - 1200;
        // The WebCrypto signer timestamps every token at issuance. Create an
        // independently signed, still-valid historical token for both drivers.
        $claims['exp'] = time() + 300;
        $old = \Firebase\JWT\JWT::encode($claims, env('JWT_SECRET'), 'HS256');
        self::assertSame($claims['iat'], $jwt->verify($old, [], env('JWT_SECRET'))['iat']);
        $response = $this->send('GET', '/me', [], ['token' => $old])->assertOk()->assertJsonMissingPath('accessToken');
        $new = $response->getCookie('token', false);
        self::assertNotNull($new);
        self::assertTrue($new->isHttpOnly());
        $refreshed = $new->getValue();
        self::assertIsString($refreshed);
        $response->assertHeader('Authorization', 'Bearer '.$refreshed);
        $after = $jwt->verify($refreshed, [], env('JWT_SECRET'));
        foreach (['id', 'deviceId', 'userId'] as $field) {
            self::assertSame($claims[$field], $after[$field]);
        }
        self::assertArrayNotHasKey('nbf', $after);
        self::assertGreaterThan($claims['iat'], $after['iat']);
        self::assertSame(1, DB::table('devices')->count());
        $this->send('POST', '/logout', [], ['token' => $old])->assertOk()->assertHeaderMissing('Authorization')->assertCookieExpired('token');
        foreach ([$old, $refreshed] as $credential) {
            $this->send('GET', '/me', [], ['token' => $credential])->assertUnauthorized()->assertHeaderMissing('Authorization')->assertCookieMissing('token');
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

    public function test_bookmarks(): void
    {
        $this->social('bookmark', 19);
    }

    public function test_follows(): void
    {
        $this->social('follow', 14);
    }

    public function test_reactions(): void
    {
        $this->social('reaction', 21);
    }

    private function social(string $kind, int $count): void
    {
        if (! is_dir(__DIR__.'/../integration/published/node_modules')) {
            self::markTestSkipped('Requires published SQLite contracts');
        }
        $node = new Process(['node', __DIR__.'/../integration/published/social.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $cases = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$kind];
        self::assertCount($count, $cases);
        $cookies = $map = $times = [];
        $a = '11111111-1234-4234-8234-111111111111';
        $b = '22222222-1234-4234-8234-222222222222';
        foreach ([$a, $b] as $who) {
            $account = $this->send('POST', '', ['email' => $who.'@example.test', 'password' => bin2hex(random_bytes(16))])->assertCreated();
            $cookies[$who] = ['token' => $account->json('accessToken')];
            $map[$who] = $account->json('user.id');
            self::assertNotEmpty($map[$who]);
        }
        foreach ($cases as $i => $case) {
            if ($kind === 'follow' && $i === 3) {
                DB::table('follows')->update(['createdAt' => '2020-01-01 00:00:00']);
                $times = [];
            }
            if ($case['policy']) {
                config(['reactions.policies' => ['article' => static fn ($context) => $context['viewerId'] === $map[$b]]]);
            }
            $url = '/api/'.$case['path'].'?'.http_build_query($case['query']);
            $request = Request::create($url, strtoupper($case['method']), [], $cookies[$case['who']] ?? [], [], ['HTTP_ACCEPT' => 'application/json', 'CONTENT_TYPE' => 'application/json', 'HTTP_ORIGIN' => 'http://localhost'], json_encode((object) $case['body'], JSON_THROW_ON_ERROR));
            $res = TestResponse::fromBaseResponse($this->kernel->handle($request), $request);
            $res->assertStatus($case['status']);
            if ($case['status'] === 204) {
                $res->assertNoContent();

                continue;
            }
            $actual = $res->json();
            $expected = $case['response'];
            if (isset($expected['id']) || isset($expected['data'])) {
                $one = isset($expected['id']);
                $rows = $one ? [$expected] : $expected['data'];
                $got = $one ? [$actual] : $actual['data'];
                self::assertCount(count($rows), $got);
                foreach ($rows as $index => $row) {
                    $id = $row['id'];
                    self::assertTrue(Str::isUuid($got[$index]['id']));
                    if (! isset($map[$id])) {
                        self::assertNotContains($got[$index]['id'], $map);
                    }
                    $map[$id] ??= $got[$index]['id'];
                    self::assertEqualsWithDelta(strtotime($row['createdAt']), strtotime($got[$index]['createdAt']), 60);
                    $times[$id] ??= $got[$index]['createdAt'];
                    $rows[$index]['createdAt'] = $times[$id];
                }
                if ($one) {
                    $expected = $rows[0];
                } else {
                    $expected['data'] = $rows;
                }
            }
            self::assertSame(json_decode(strtr(json_encode($expected, JSON_THROW_ON_ERROR), $map), true, flags: JSON_THROW_ON_ERROR), $actual, "$kind $i");
        }
    }

    public function test_notification_center(): void
    {
        $this->noticeCases('center');
    }

    public function test_notification_http(): void
    {
        $this->noticeCases('api');
    }

    public function test_topic_preferences(): void
    {
        $this->noticeCases('prefs');
    }

    private function noticeCases(string $kind): void
    {
        if (! is_dir(__DIR__.'/../integration/published/node_modules')) {
            self::markTestSkipped('Requires published SQLite contracts');
        }
        $node = new Process(['node', __DIR__.'/../integration/published/notifications.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $cookies = $map = [];
        $a = '11111111-1234-4234-8234-111111111111';
        $b = '22222222-1234-4234-8234-222222222222';
        foreach ([$a, $b] as $who) {
            $account = $this->send('POST', '', ['email' => $who.'@example.test', 'password' => bin2hex(random_bytes(16))])->assertCreated();
            $cookies[$who] = ['token' => $account->json('accessToken')];
            $map[$who] = $account->json('user.id');
        }
        $replace = static function (mixed $value) use (&$map): mixed {
            return json_decode(strtr(json_encode($value, JSON_THROW_ON_ERROR), $map), true, flags: JSON_THROW_ON_ERROR);
        };
        $center = app(NotificationCenter::class);
        $items = [];
        if ($kind !== 'prefs') {
            $items = $center->sendBulk($replace($ref['input']));
            self::assertCount(3, $items);
            foreach ($ref['rows'] as $index => $item) {
                $actual = $items[$index];
                self::assertTrue(Str::isUuid($actual['id']));
                self::assertNotContains($actual['id'], $map);
                $map[$item['id']] = $actual['id'];
                self::assertEqualsWithDelta(strtotime($item['createdAt']), strtotime($actual['createdAt']), 60);
                $item['createdAt'] = $actual['createdAt'];
                self::assertSame($replace($item), json_decode(json_encode($actual, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR));
                DB::table('notifications')->where('id', $actual['id'])->update(['created_at' => "2023-11-14T22:13:20.00{$index}Z"]);
            }
        }
        if ($kind === 'center') {
            self::assertSame($ref['empty'], $center->sendBulk([]));
            self::assertSame($ref['count'], $center->getUnreadCount($map[$b]));
            $center->markAllRead($map[$a]);
            self::assertFalse($center->deleteNotification($map[$b], $items[0]['id']));
            self::assertTrue($center->deleteNotification($map[$a], $items[0]['id']));
            self::assertSame($replace($ref['filtered']), $center->getAll($map[$a], ['read' => true]));
            $bad = $replace($ref['input']);
            $bad[1]['notification']['title'] = null;
            try {
                $center->sendBulk($bad);
                self::fail('Invalid insert should roll back the batch');
            } catch (QueryException) {
                self::assertSame(2, DB::table('notifications')->count());
            }

            return;
        }
        self::assertCount($kind === 'api' ? 25 : 10, $ref[$kind]);
        foreach ($ref[$kind] as $index => $case) {
            $url = '/api/'.strtr($case['path'], $map).'?'.http_build_query($case['query']);
            $request = Request::create($url, strtoupper($case['method']), [], $cookies[$case['who']] ?? [], [], ['HTTP_ACCEPT' => 'application/json', 'CONTENT_TYPE' => 'application/json', 'HTTP_ORIGIN' => 'http://localhost'], json_encode((object) $case['body'], JSON_THROW_ON_ERROR));
            $res = TestResponse::fromBaseResponse($this->kernel->handle($request), $request);
            $res->assertStatus($case['status']);
            if ($case['status'] === 204) {
                $res->assertNoContent();

                continue;
            }
            self::assertSame($replace($case['response']), $res->json(), "$kind $index");
        }
        if ($kind === 'prefs') {
            $provider = app(TopicPreferences::class);
            self::assertSame($ref['enabled'], array_map(fn ($type) => $provider->isEnabled($map[$a], $type, 'email'), ['post', 'comment', 'other']));
        }
    }

    /** @return array<string,mixed> */
    private function flagsReference(): array
    {
        if (! is_dir(__DIR__.'/../integration/published/node_modules')) {
            self::markTestSkipped('Requires published SQLite contracts');
        }
        $node = new Process(['node', __DIR__.'/../integration/published/flags.mjs'], null, ['LOG_LEVEL' => 'silent']);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_flag_provider(): void
    {
        $cases = $this->flagsReference()['db'];
        self::assertCount(160, $cases);
        $provider = app(FeatureFlags::class);
        $times = [];
        foreach ($cases as $i => $case) {
            $method = $case['op'];
            try {
                $result = $provider->$method(...$case['args']);
            } catch (\RuntimeException $e) {
                self::assertSame($case['error'] ?? null, $e->getMessage());

                continue;
            }
            self::assertArrayNotHasKey('error', $case);
            $expected = $case['result'];
            if (isset($expected['createdAt']) || $method === 'getAllFlags') {
                $one = $method !== 'getAllFlags';
                $rows = $one ? [$expected] : $expected;
                $actual = $one ? [$result] : $result;
                self::assertCount(count($rows), $actual);
                foreach ($rows as $index => $row) {
                    foreach (['createdAt', 'updatedAt'] as $key) {
                        $got = $actual[$index][$key];
                        self::assertMatchesRegularExpression('/\.\d{3}Z$/D', $got);
                        self::assertEqualsWithDelta(strtotime($row[$key]), strtotime($got), 30);
                        if ($key === 'updatedAt' && $method === 'setFlag') {
                            $times[$row['name']][$key] = $got;
                        }
                        $times[$row['name']][$key] ??= $got;
                        $rows[$index][$key] = $times[$row['name']][$key];
                    }
                }
                $expected = $one ? $rows[0] : $rows;
            }
            self::assertSame($expected, $result, "$i $method");
        }
    }

    public function test_flag_routes(): void
    {
        $cases = $this->flagsReference()['routes'];
        self::assertCount(23, $cases);
        $map = $cookies = $times = [];
        foreach (['11111111-1234-4234-8234-111111111111', '22222222-1234-4234-8234-222222222222'] as $who) {
            $account = $this->send('POST', '', ['email' => $who.'@example.test', 'password' => bin2hex(random_bytes(16))])->assertCreated();
            $cookies[$who] = ['token' => $account->json('accessToken')];
            $map[$who] = $account->json('user.id');
        }
        foreach ($cases as $i => $case) {
            $url = '/api/flags'.strtr($case['path'], $map);
            $request = Request::create($url, $case['method'], [], $cookies[$case['user']] ?? [], [], ['HTTP_ACCEPT' => 'application/json', 'CONTENT_TYPE' => 'application/json', 'HTTP_ORIGIN' => 'http://localhost'], json_encode((object) ($case['body'] ?? []), JSON_THROW_ON_ERROR));
            $res = TestResponse::fromBaseResponse($this->kernel->handle($request), $request);
            $res->assertStatus($case['status']);
            if ($case['status'] === 204) {
                $res->assertNoContent();

                continue;
            }
            $actual = $res->json();
            $expected = $case['result'];
            if ($case['status'] === 201) {
                self::assertTrue(Str::isUuid($actual['id']));
                self::assertNotContains($actual['id'], $map);
                $map[$expected['id']] = $actual['id'];
                foreach (['created_at', 'updated_at'] as $key) {
                    if (isset($expected[$key])) {
                        self::assertEqualsWithDelta(strtotime($expected[$key]), strtotime($actual[$key]), 30);
                        $times[$expected[$key]] = $actual[$key];
                    }
                }
            }
            self::assertSame(json_decode(strtr(json_encode($expected, JSON_THROW_ON_ERROR), $map + $times), true, flags: JSON_THROW_ON_ERROR), $actual, "flags $i");
        }
    }

    private function comparePublishedRoutes(string $resource, int $count): void
    {
        if (! is_dir(__DIR__.'/../integration/published/node_modules')) {
            self::markTestSkipped('Requires published SQLite contracts');
        }
        $node = new Process(['node', __DIR__.'/../integration/published/'.$resource.'.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $cases = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount($count, $cases);
        $map = $cookies = $times = [];
        foreach (['11111111-1234-4234-8234-111111111111', '22222222-1234-4234-8234-222222222222'] as $who) {
            $account = $this->send('POST', '', ['email' => $who.'@example.test', 'password' => bin2hex(random_bytes(16))])->assertCreated();
            if ($resource === 'products' && str_starts_with($who, '111')) {
                $claims = app(Jwt::class)->verify($account->json('accessToken'), [], env('JWT_SECRET'));
                $claims['role'] = 'admin';
                $cookies[$who] = ['token' => \Firebase\JWT\JWT::encode($claims, env('JWT_SECRET'), 'HS256')];
            } else {
                $cookies[$who] = ['token' => $account->json('accessToken')];
            }$map[$who] = $account->json('user.id');
        }
        foreach ($cases as $i => $case) {
            $url = '/api/'.$resource.strtr($case['path'], $map);
            $request = Request::create($url, $case['method'], [], $cookies[$case['user']] ?? [], [], ['HTTP_ACCEPT' => 'application/json', 'CONTENT_TYPE' => 'application/json', 'HTTP_ORIGIN' => 'http://localhost'], json_encode((object) ($case['body'] ?? []), JSON_THROW_ON_ERROR));
            $res = TestResponse::fromBaseResponse($this->kernel->handle($request), $request);
            $res->assertStatus($case['status']);
            if ($case['status'] === 204) {
                $res->assertNoContent();

                continue;
            }
            $actual = $res->json();
            $expected = $case['result'];
            if ($case['status'] === 201) {
                self::assertTrue(Str::isUuid($actual['id']));
                self::assertNotContains($actual['id'], $map);
                $map[$expected['id']] = $actual['id'];
            }
            if (in_array($case['status'], [200, 201], true)) {
                if (isset($expected['data'])) {
                    if (isset($expected['perPage'])) {
                        self::assertSame($expected['page'], $actual['page']);
                        self::assertSame($expected['perPage'], $actual['perPage']);
                    }
                    self::assertSame(array_keys($expected), array_keys($actual));
                    $actual = $actual['data'];
                    $expected = $expected['data'];
                }
                $list = array_is_list($expected);
                $rows = $list ? $expected : [$expected];
                foreach ($rows as $idx => $row) {
                    $item = $list ? $actual[$idx] : $actual;
                    foreach (array_key_exists('updatedAt', $row) ? ['createdAt', 'updatedAt'] : ['createdAt'] as $key) {
                        self::assertEqualsWithDelta(strtotime($row[$key]), strtotime($item[$key]), 30);
                        if ($case['status'] === 201 || ($resource !== 'addresses' && $case['method'] === 'PATCH' && $key === 'updatedAt')) {
                            self::assertSame(strlen($row[$key]), strlen($item[$key]));
                            $times[$row['id']][$key] = $item[$key];
                        }
                        self::assertArrayHasKey($key, $times[$row['id']]);
                        $rows[$idx][$key] = $times[$row['id']][$key] ?? throw new \LogicException('Missing timestamp');
                    }
                }
                $expected = $list ? $rows : $rows[0];
            }
            self::assertSame(json_decode(strtr(json_encode($expected, JSON_THROW_ON_ERROR), $map), true, flags: JSON_THROW_ON_ERROR), $actual, "$resource $i");
        }
    }

    public function test_project_routes(): void
    {
        $this->comparePublishedRoutes('projects', 21);
    }

    public function test_product_routes(): void
    {
        $this->comparePublishedRoutes('products', 36);
    }

    public function test_property_routes(): void
    {
        $this->comparePublishedRoutes('properties', 54);
    }

    public function test_address_routes(): void
    {
        $this->comparePublishedRoutes('addresses', 32);
    }

    public function test_tasks(): void
    {
        if (! is_dir(__DIR__.'/../integration/published/node_modules')) {
            self::markTestSkipped('Requires published SQLite contracts');
        }
        $node = new Process(['node', __DIR__.'/../integration/published/tasks.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $cases = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(36, $cases);
        $cookies = $map = $times = [];
        foreach (['11111111-1234-4234-8234-111111111111', '22222222-1234-4234-8234-222222222222'] as $who) {
            $account = $this->send('POST', '', ['email' => $who.'@example.test', 'password' => bin2hex(random_bytes(16))])->assertCreated();
            $cookies[$who] = ['token' => $account->json('accessToken')];
        }
        foreach ($cases as $index => $case) {
            $path = $case['path'];
            $data = $case['body'];
            if ($path === '/:id') {
                $path = '/'.$map[$data['id']];
                $data = $data['patch'] ?? [];
            }
            $url = '/api/tasks'.rtrim($path, '/').'?'.http_build_query($case['query']);
            $request = Request::create(strtr($url, $map), strtoupper($case['method']), [], $cookies[$case['who']] ?? [], [], ['HTTP_ACCEPT' => 'application/json', 'CONTENT_TYPE' => 'application/json', 'HTTP_ORIGIN' => 'http://localhost'], strtr(json_encode((object) $data, JSON_THROW_ON_ERROR), $map));
            $response = TestResponse::fromBaseResponse($this->kernel->handle($request), $request);
            $response->assertStatus($case['status']);
            if ($case['status'] === 204) {
                $response->assertNoContent();

                continue;
            }
            if ($case['status'] === 201) {
                $id = $response->json('id');
                self::assertTrue(Str::isUuid($id));
                self::assertNotContains($id, $map);
                $map[$case['response']['id']] = $id;
            }
            $expected = json_decode(strtr(json_encode($case['response'], JSON_THROW_ON_ERROR), $map), true, flags: JSON_THROW_ON_ERROR);
            $actual = $response->json();
            if ($case['status'] < 300 && ! isset($expected['updated'])) {
                $list = array_is_list($expected);
                $rows = $list ? $expected : [$expected];
                foreach ($rows as $i => $task) {
                    $row = $list ? $actual[$i] : $actual;
                    foreach (['created_at', 'updated_at', 'completed_at'] as $key) {
                        if ($task[$key] === null) {
                            continue;
                        }
                        self::assertMatchesRegularExpression($key === 'completed_at' ? '/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/D' : '/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/D', $row[$key]);
                        self::assertEqualsWithDelta(strtotime($task[$key]), strtotime($row[$key]), 60);
                        $times[$task['id']][$key][$task[$key]] ??= $row[$key];
                        $rows[$i][$key] = $times[$task['id']][$key][$task[$key]];
                    }
                }
                $expected = $list ? $rows : $rows[0];
            }
            self::assertSame($expected, $actual, "Published task request $index");
        }
    }

    public function test_comments(): void
    {
        if (! is_dir(__DIR__.'/../integration/published/node_modules')) {
            self::markTestSkipped('Requires published SQLite contracts');
        }
        $node = new Process(['node', __DIR__.'/../integration/published/comments.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $contract = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $routes = array_column($contract['routes'], null, 'handler');
        $map = $cookies = [];
        foreach (['11111111-1234-4234-8234-111111111111', 'other'] as $who) {
            $signup = $this->send('POST', '', ['email' => $who.'@example.test', 'password' => bin2hex(random_bytes(12))])->assertCreated();
            $map[$who] = $signup->json('user.id');
            $cookies[$who] = ['token' => $signup->json('accessToken')];
        }
        $seen = [];
        foreach ($contract['entries'] as $entry) {
            $route = $routes[$entry['handler']];
            $seen[$entry['handler']] = true;
            $path = $route['path'];
            foreach ($entry['params'] as $key => $value) {
                $path = str_replace(':'.$key, $map[$value] ?? $value, $path);
            }
            $body = $entry['body'];
            if (isset($body['parentId'])) {
                $body['parentId'] = $map[$body['parentId']] ?? $body['parentId'];
            }
            $request = Request::create('/api'.$path.'?'.http_build_query($entry['query']), strtoupper($route['method']), [], $cookies[$entry['who']] ?? [], [], ['HTTP_ACCEPT' => 'application/json', 'CONTENT_TYPE' => 'application/json', 'HTTP_ORIGIN' => 'http://localhost'], json_encode((object) $body, JSON_THROW_ON_ERROR));
            $result = TestResponse::fromBaseResponse($this->kernel->handle($request), $request);
            $result->assertStatus($entry['status']);
            if ($entry['status'] === 204) {
                $result->assertNoContent();

                continue;
            }
            $expected = $entry['response'];
            if ($entry['status'] === 201) {
                self::assertTrue(Str::isUuid($result->json('id')));
                $map[$expected['id']] = $result->json('id');
            }
            $this->matchComment($expected, $result->json(), $map);
            $result->assertExactJson($expected);
        }
        self::assertEqualsCanonicalizing(array_keys($routes), array_keys($seen));
    }

    /** @param array<mixed> $expected
     * @param array<mixed> $actual
     * @param array<string,string> $map */
    private function matchComment(array &$expected, array $actual, array $map): void
    {
        foreach ($expected as $key => &$value) {
            if (is_array($value)) {
                $this->matchComment($value, $actual[$key], $map);
            } elseif (is_string($value) && in_array($key, ['createdAt', 'updatedAt', 'editedAt'], true)) {
                self::assertMatchesRegularExpression('/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/', $actual[$key]);
                self::assertLessThan(60, abs(time() - (int) strtotime($actual[$key])));
                $value = $actual[$key];
            } elseif (is_string($value)) {
                $value = $map[$value] ?? $value;
            }
        }
        if (isset($actual['editedAt'])) {
            self::assertGreaterThan($actual['createdAt'], $actual['updatedAt']);
        }
    }

    public function test_guest_comments_and_parent_permissions(): void
    {
        $service = app(Comments::class);
        $registry = app(Bonds::class);
        $registry->bond('comment-access', 'article', static fn (array $context) => $context['resourceId'] === 'public' && $context['action'] !== 'moderate');
        $guest = $service->createNumberedComment('article', 'public', null, ['body' => '  testing ', 'authorName' => '  Alex ']);
        self::assertSame('Alex', $guest->authorName);
        self::assertSame('testing', $guest->body);
        self::assertSame(1, $guest->number);
        self::assertSame(1, $service->numberComment($guest->id));
        self::assertSame([$guest->id => 1], $service->commentNumbers([$guest->id]));
        self::assertEquals($guest, $service->getCommentByNumber(1));
        self::assertNull($service->getCommentByNumber(0));
        foreach (['article/public' => 200, 'article/private' => 404, 'unknown/public' => 404] as $target => $status) {
            $req = Request::create('/api/'.$target.'/comments', 'GET');
            app()->instance('request', $req);
            self::assertSame($status, $service->list($req, ...explode('/', $target))->getStatusCode());
        }
        try {
            $service->createComment('article', 'private', null, ['authorName' => 'Alex', 'body' => 'restricted']);
            self::fail('Comment should not be written');
        } catch (CommentResourceAccessError) {
            self::assertNull($service->getCommentByNumber(2));
        }
        $this->expectException(\InvalidArgumentException::class);
        $this->expectExceptionMessage('Author name is required for guest comments');
        $service->createComment('article', 'public', null, ['body' => 'anonymous']);
    }

    public function test_two_factor_account_lifecycle(): void
    {
        $now = 1800000015;
        $totp = new Totp(static function () use (&$now): int {
            return $now;
        });
        app(Bonds::class)->bond('two-factor', $totp);
        $input = ['email' => 'account@example.test', 'password' => bin2hex(random_bytes(15))];
        $signup = $this->send('POST', '', $input)->assertCreated();
        $cookies = ['token' => $signup->json('accessToken')];
        $path = '/'.$signup->json('user.id').'/verify-two-factor';
        $this->send('POST', $path, ['action' => 'setup'])->assertUnauthorized();
        $this->send('POST', $path, ['action' => 'enable', 'token' => '123456'], $cookies)->assertStatus(400)->assertJsonPath('errorKey', 'user.error.noPendingTwoFactorSetup');
        $setup = $this->send('POST', $path, ['action' => 'setup'], $cookies)->assertOk();
        $this->send('GET', '/me', [], $cookies)->assertJsonPath('hasPendingTwoFactor', true)->assertJsonMissingPath('props.pendingTwoFactorSecret');
        $node = new Process(['node', '--input-type=module', '-e', <<<'JS'
import {generateSync} from 'otplib'
import {text} from 'node:stream/consumers'
const secret=await text(process.stdin)
console.log(JSON.stringify([1800000015,1800000045,1800000075].map(epoch=>generateSync({secret,epoch}))))
JS], __DIR__.'/published');
        [$first,$second,$third] = json_decode($node->setInput($setup->json('secret'))->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $this->send('POST', $path, ['action' => 'enable', 'token' => $first], $cookies)->assertOk()->assertExactJson(['twoFactorEnabled' => true]);
        $this->send('GET', '/me', [], $cookies)->assertJsonPath('twoFactorEnabled', true)->assertJsonPath('hasPendingTwoFactor', false)->assertJsonMissingPath('props.twoFactorSecret');
        $this->send('POST', '/log-in', $input)->assertStatus(206)->assertExactJson(['twoFactorRequired' => true])->assertCookieMissing('token');
        $this->send('POST', '/log-in', $input + ['twoFactorToken' => $first])->assertForbidden()->assertJsonPath('errorKey', 'user.error.invalidTwoFactorToken');
        $now += 30;
        $this->send('POST', '/log-in', $input + ['twoFactorToken' => $second])->assertOk()->assertCookie('token', null, false);
        $this->send('POST', $path, ['action' => 'disable', 'token' => $second], $cookies)->assertForbidden();
        $now += 30;
        $this->send('POST', $path, ['action' => 'disable', 'token' => $third], $cookies)->assertOk()->assertExactJson(['twoFactorEnabled' => false]);
        $this->send('POST', '/log-in', $input)->assertOk();
    }

    public function test_account_rate_limits(): void
    {
        $registry = app(Bonds::class);
        $registry->bond('two-factor', new Totp);
        $registry->bond('rate-limit', new MemoryRateLimit);
        $signup = $this->send('POST', '', ['email' => 'limited@example.test', 'password' => bin2hex(random_bytes(10))])->assertCreated();
        $path = '/'.$signup->json('user.id').'/verify-two-factor';
        $cookies = ['token' => $signup->json('accessToken')];
        for ($i = 0; $i < 5; $i++) {
            $this->send('POST', $path, ['action' => 'enable'], $cookies)->assertStatus(400)->assertHeader('RateLimit-Limit', '5')->assertHeader('RateLimit-Remaining', (string) (4 - $i));
        }
        $this->send('POST', $path, ['action' => 'enable'], $cookies)->assertStatus(429)->assertHeader('Retry-After')->assertJsonPath('errorKey', 'user.error.tooManyRequests');
    }

    public function test_profile_fields_match_published_handler(): void
    {
        $password = bin2hex(random_bytes(12));
        $email = 'owner@example.test';
        $this->send('POST', '', ['username' => 'taken', 'email' => 'taken@example.test', 'password' => $password])->assertCreated();
        $signup = $this->send('POST', '', compact('email', 'password'))->assertCreated();
        $cookies = ['token' => $signup->json('accessToken')];
        $id = $signup->json('user.id');
        $inputs = [[], ['emailVerified' => true], ['username' => '  '], ['username' => '!invalid'], ['username' => 'taken'], ['username' => '  user.one_2-3  '], ['email' => 'invalid'], ['email' => 'taken@example.test'], ['email' => ' next@example.test '], ['email' => 'next@example.test', 'currentPassword' => 'wrong'], ['email' => strtoupper($email)], ['name' => 'New', 'bio' => 'Bio', 'avatar' => 'https://example.test/a', 'oauthData' => ['label' => 'ok']], ['oauthData' => null], ['bio' => str_repeat('🟢', 501)], ['avatar' => str_repeat('x', 262145)], ['bio' => null, 'avatar' => ''], ['email' => ' NEXT@EXAMPLE.TEST ', 'currentPassword' => $password], ['email' => null], ['email' => null, 'currentPassword' => $password]];
        $node = new Process(['node', __DIR__.'/published/profile.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $node->setInput(json_encode(compact('id', 'email', 'password', 'inputs'), JSON_THROW_ON_ERROR))->mustRun();
        $expected = json_decode($node->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(count($inputs), $expected);
        foreach ($inputs as $i => $input) {
            $want = $expected[$i];
            $response = $this->send('PATCH', '/'.$id, $input, $cookies)->assertStatus($want['statusCode']);
            if (isset($want['body']['props']['updatedAt'])) {
                self::assertMatchesRegularExpression('/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/', $response->json('props.updatedAt'));
                $want['body']['props']['updatedAt'] = $response->json('props.updatedAt');
            }
            $response->assertExactJson($want['body']);
        }
        $this->send('GET', '/me', [], $cookies)->assertJsonPath('props.username', 'user.one_2-3')->assertJsonPath('props.name', 'New')->assertJsonPath('props.email', null)->assertJsonPath('props.bio', null)->assertJsonPath('props.avatar', null)->assertJsonMissingPath('props.oauthData')->assertJsonMissingPath('user.oauthData');
        self::assertSame(['label' => 'ok'], json_decode(DB::table('users')->where('id', $id)->value('oauthData'), true, flags: JSON_THROW_ON_ERROR));
    }

    public function test_email_and_password_share_a_credential_change_limit(): void
    {
        $this->send('POST', '/logout')->assertUnauthorized();
        $signup = $this->send('POST', '', ['email' => 'owner@example.test', 'password' => bin2hex(random_bytes(10))])->assertCreated();
        $cookies = ['token' => $signup->json('accessToken')];
        $path = '/'.$signup->json('user.id');
        app(Bonds::class)->bond('rate-limit', new MemoryRateLimit);
        $this->send('PATCH', '/'.Str::uuid(), ['email' => 'attempt@example.test'], $cookies)->assertForbidden();
        for ($i = 0; $i < 10; $i++) {
            $this->send('PATCH', $path, ['email' => "new$i@example.test"], $cookies)->assertStatus(400)->assertHeader('RateLimit-Limit', '10')->assertHeader('RateLimit-Remaining', (string) (9 - $i));
        }
        $this->send('PATCH', $path.'/password', [], $cookies)->assertStatus(429)->assertHeader('Retry-After')->assertJsonPath('errorKey', 'user.error.tooManyRequests');
        $this->send('PATCH', '/me', ['email' => 'new@example.test'], $cookies)->assertStatus(429);
        $this->send('PATCH', $path, ['name' => 'Allowed'], $cookies)->assertOk();
    }

    public function test_partitioned_preview_session_cookie_flags(): void
    {
        $_SERVER['MOL_CROSS_SITE_COOKIES'] = $_ENV['MOL_CROSS_SITE_COOKIES'] = '1';
        $session = app(Session::class);
        foreach (['token', 'sessionId', 'oauth_state', 'oauth_verifier', 'oauth_redirect', 'mol_auth'] as $name) {
            $cookie = $session->cookie($name, 'example', time() + 60);
            self::assertSame('none', $cookie->getSameSite());
            self::assertTrue($cookie->isSecure());
            self::assertTrue($cookie->isPartitioned());
            self::assertSame($name !== 'mol_auth', $cookie->isHttpOnly());
            self::assertNull($cookie->getDomain());
            self::assertSame('/', $cookie->getPath());
        }
    }

    public function test_oauth_pkce_and_errors(): void
    {
        $_SERVER['APP_ORIGIN'] = $_ENV['APP_ORIGIN'] = 'https://app.example.test';
        $node = new Process(['node', __DIR__.'/published/oauth-login.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $registry = app(Bonds::class);
        $registry->bond('oauth', 'fixture', new class
        {
            /** @param array<string,string> $params */
            public function getAuthorizeUrl(array $params): string
            {
                return 'https://example.test/start?'.http_build_query($params);
            }

            public function verify(): null
            {
                return null;
            }
        });
        $registry->bond('oauth', 'empty', new class
        {
            public function getAuthorizeUrl(): null
            {
                return null;
            }
        });
        self::assertCount(5, $ref['rows']);
        foreach ($ref['rows'] as $row) {
            $want = $row['response'];
            $response = $this->send('GET', '/oauth/'.$row['provider'].'?redirect_to='.rawurlencode($row['path']))->assertStatus($want['statusCode']);
            if (isset($want['body'])) {
                $response->assertExactJson($want['body']);
            }
            foreach ($row['cookies'] as $key => $expected) {
                $cookie = $response->getCookie($key, false);
                self::assertNotNull($cookie);
                $options = $expected['options'];
                self::assertSame($options['httpOnly'], $cookie->isHttpOnly());
                self::assertSame($options['secure'], $cookie->isSecure());
                self::assertSame($options['sameSite'], $cookie->getSameSite());
                self::assertSame($options['path'], $cookie->getPath());
                if ($key === 'oauth_redirect') {
                    self::assertSame($expected['value'], $cookie->getValue() ?? '');
                }
                if ($expected['value'] !== '') {
                    self::assertEqualsWithDelta($options['maxAge'] / 1000, $cookie->getExpiresTime() - time(), 2);
                }
            }
            if (isset($want['headers'])) {
                $state = $response->getCookie('oauth_state', false)?->getValue();
                $verifier = $response->getCookie('oauth_verifier', false)?->getValue();
                self::assertIsString($state);
                self::assertIsString($verifier);
                self::assertMatchesRegularExpression('/^[0-9a-f]{64}$/D', $state);
                self::assertMatchesRegularExpression('/^[a-zA-Z0-9_-]{43}$/D', $verifier);
                parse_str((string) parse_url($want['headers']['Location'], PHP_URL_QUERY), $expectedParams);
                $expectedParams['state'] = $state;
                $expectedParams['codeChallenge'] = rtrim(strtr(base64_encode(hash('sha256', $verifier, true)), '+/', '-_'), '=');
                parse_str((string) parse_url((string) $response->headers->get('Location'), PHP_URL_QUERY), $actual);
                self::assertEquals($expectedParams, $actual);
            }
        }
        self::assertCount(6, $ref['errors']);
        foreach ($ref['errors'] as $row) {
            $want = $row['response'];
            $response = $this->send('POST', '/log-in/oauth', $row['body'], ['oauth_state' => 'valid'])->assertStatus($want['statusCode'])->assertExactJson($want['body']);
            foreach ($row['clear'] as $key) {
                $response->assertCookieExpired($key);
            }
        }
    }

    public function test_verified_oauth_identity_and_collision(): void
    {
        $_SERVER['APP_ORIGIN'] = $_ENV['APP_ORIGIN'] = 'https://app.example.test';
        $fixture = new class
        {
            public bool $verified = false;

            public string $subject = 'identity';

            /** @var list<string|null> */
            public array $args = [];

            /** @return array<string,mixed> */
            public function verify(string $code, ?string $verifier, ?string $redirect): array
            {
                $this->args = [$code, $verifier, $redirect];

                return ['username' => '--user :)@provider', 'oauthServer' => 'fixture', 'oauthId' => $this->subject, 'email' => 'Owner@example.test', 'emailVerified' => $this->verified, 'oauthData' => ['label' => 'private']];
            }
        };
        app(Bonds::class)->bond('oauth', 'fixture', $fixture);
        $login = fn () => $this->send('POST', '/log-in/oauth', ['server' => 'fixture', 'code' => 'x', 'state' => 'valid', 'redirect_uri' => 'https://outside.test', 'codeVerifier' => 'untrusted'], ['oauth_state' => 'valid', 'oauth_verifier' => 'expected', 'oauth_redirect' => '//outside.test']);
        $input = ['email' => 'owner@example.test', 'password' => bin2hex(random_bytes(14))];
        $old = $this->send('POST', '', $input)->assertCreated();
        $id = $old->json('user.id');
        $login()->assertStatus(409)->assertJsonPath('errorKey', 'user.error.oauthEmailCollision');
        self::assertSame(['x', 'expected', 'https://app.example.test'], $fixture->args);
        $fixture->verified = true;
        $success = $login()->assertOk()->assertJsonPath('props.id', $id)->assertJsonPath('props.emailVerified', true)->assertJsonMissingPath('props.oauthData')->assertJsonMissingPath('props.oauthId')->assertJsonMissingPath('accessToken');
        $this->send('GET', '/me', [], ['token' => $old->json('accessToken')])->assertUnauthorized();
        $this->send('POST', '/log-in', $input)->assertForbidden();
        $this->send('GET', '/me', [], ['token' => $success->getCookie('token', false)?->getValue() ?? ''])->assertOk()->assertJsonPath('props.id', $id)->assertJsonMissingPath('props.oauthData');
        $login()->assertOk()->assertJsonPath('props.id', $id);
        $fixture->subject = 'another';
        $login()->assertStatus(409);
        $fixture->subject = 'identity';
        DB::table('users')->where('id', $id)->update(['twoFactorSecret' => 'enabled']);
        $login()->assertForbidden()->assertJsonPath('twoFactorRequired', true);
        DB::table('users')->where('id', $id)->delete();
        $created = $login()->assertOk()->assertJsonPath('props.username', 'user')->assertJsonMissingPath('props.passwordHash');
        self::assertNotSame($id, $created->json('props.id'));
        $fresh = $created->json('props.id');
        $cookies = ['token' => $created->getCookie('token', false)?->getValue() ?? ''];
        $this->send('GET', '/me', [], $cookies)->assertOk()->assertJsonPath('props.oauthServer', 'fixture')->assertJsonPath('props.emailVerified', true)->assertJsonMissingPath('props.oauthId');
        $password = bin2hex(random_bytes(16));
        $this->send('PATCH', '/'.$fresh.'/password', ['newPassword' => $password], $cookies)->assertOk()->assertExactJson(['success' => true]);
        $this->send('PATCH', '/'.$fresh.'/password', ['newPassword' => bin2hex(random_bytes(16))], $cookies)->assertStatus(400)->assertJsonPath('errorKey', 'user.error.currentPasswordRequired');
        $this->send('POST', '/log-in', ['email' => $created->json('props.email'), 'password' => $password])->assertOk()->assertJsonPath('user.id', $fresh);
    }

    public function test_billing_routes_against_published_handlers(): void
    {
        $signup = $this->send('POST', '', ['email' => 'plan@example.test', 'password' => bin2hex(random_bytes(12))])->assertCreated();
        $id = $signup->json('user.id');
        $cookies = ['token' => $signup->json('accessToken')];
        $node = new Process(['node', __DIR__.'/published/billing.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $node->setInput(json_encode(compact('id'), JSON_THROW_ON_ERROR))->mustRun();
        $ref = json_decode($node->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $registry = app(Bonds::class);
        $registry->bond('plans', new class($ref['plans'])
        {
            /** @param list<array<string,string>> $plans */
            public function __construct(private array $plans) {}

            /** @return array<string,string>|null */
            public function findPlan(string $key): ?array
            {
                return array_find($this->plans, static fn ($p) => $p['planKey'] === $key);
            }

            /** @return array<string,string>|null */
            public function findPlanByProductId(string $key): ?array
            {
                return array_find($this->plans, static fn ($p) => ($p['platformProductId'] ?? null) === $key);
            }
        });
        $gateway = new class($ref['verified'])
        {
            /** @var list<array<string,mixed>> */
            public array $calls = [];

            /** @param array<string,mixed> $verified */
            public function __construct(private array $verified) {}

            /** @param array<string,mixed> $options
             * @return array<string,string> */
            public function updateSubscription(array $options): array
            {
                $this->calls[] = $options;

                return ['checkoutUrl' => 'https://pay.invalid/session'];
            }

            /** @return array<string,string> */
            public function createPortalSession(): array
            {
                return ['id' => 'example', 'url' => 'https://pay.invalid/portal'];
            }

            /** @return array<string,mixed>|null */
            public function verifySubscription(string $ref): ?array
            {
                return match ($ref) {
                    'valid' => $this->verified,'foreign' => ['data' => ['customerId' => 'other']] + $this->verified,default => null
                };
            }

            /** @return array<string,mixed>|null */
            public function handleWebhookEvent(Request $request): ?array
            {
                return $request->header('x-fixture') === 'verified' ? $request->json()->all() : null;
            }
        };
        $registry->bond('payments', 'pay', $gateway);
        $registry->bond('payments', 'store', new class($ref['verified'])
        {
            /** @param array<string,mixed> $verified */
            public function __construct(private array $verified) {}

            /** @return array<string,mixed>|null */
            public function verifyReceipt(string $receipt, string $product): ?array
            {
                return $receipt === 'valid' ? ['productId' => $product, 'transactionId' => 'storeTx'] + $this->verified : null;
            }

            /** @param array<string,mixed> $body
             * @return array<string,mixed> */
            public function parseNotification(array $body): array
            {
                return $body;
            }
        });
        $registry->bond('paymentRecords', new class
        {
            /** @var array<string,array<string,mixed>> */
            private array $data = [];

            /** @return array<string,mixed>|null */
            public function findByCustomerData(string $provider, string $key, string $value): ?array
            {
                return array_find($this->data, static fn ($row) => $row['platformKey'] === $provider && ($row['data'][$key] ?? null) === $value);
            }

            public function findByUserId(): null
            {
                return null;
            }

            /** @return array<string,mixed>|null */
            public function findByTransaction(string $platform, string $tx): ?array
            {
                return $this->data[$platform.$tx] ?? null;
            }

            /** @param array<string,mixed> $input */
            public function store(array $input): void
            {
                $this->data[$input['platformKey'].$input['transactionId']] = $input;
            }
        });
        self::assertCount(18, $ref['rows']);
        foreach ($ref['rows'] as $row) {
            $want = $row['response'];
            $path = match ($row['name']) {
                'billingPortal' => 'billing-portal/'.$row['provider'],
                'verifyPayment' => 'verify-payment/'.$row['provider'],
                default => 'plan',
            };
            $method = $path === 'plan' ? 'PATCH' : ($row['query'] ? 'GET' : 'POST');
            $url = '/'.$id.'/'.$path.($row['query'] ? '?'.http_build_query($row['query']) : '');
            $response = $this->send($method, $url, $row['body'], $cookies)->assertStatus($want['statusCode']);
            if (isset($want['body']['props']['updatedAt'])) {
                self::assertMatchesRegularExpression('/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/', $response->json('props.updatedAt'));
                $want['body']['props']['updatedAt'] = $response->json('props.updatedAt');
            }
            $response->assertExactJson($want['body']);
        }
        self::assertSame($ref['calls'], $gateway->calls);
        $secondary = $this->send('POST', '', ['email' => 'other@example.test', 'password' => bin2hex(random_bytes(12))])->assertCreated();
        $this->send('POST', '/'.$secondary->json('user.id').'/verify-payment/store', ['receipt' => 'valid', 'planKey' => 'app'], ['token' => $secondary->json('accessToken')])->assertForbidden()->assertJsonPath('errorKey', 'user.payment.transactionAlreadyClaimed');
        $this->send('POST', '/payment-notification/pay', [])->assertStatus(400)->assertExactJson(['error' => 'Invalid webhook event']);
        $event = ['type' => 'revoked', 'transactionId' => 'storeTx'];
        $this->send('POST', '/payment-notification/store', $event)->assertUnauthorized();
        $user = DB::table('users')->where('id', $id);
        self::assertSame('pro', $user->value('planKey'));
        $secret = bin2hex(random_bytes(20));
        $_SERVER['PAYMENT_NOTIFICATION_SECRET'] = $_ENV['PAYMENT_NOTIFICATION_SECRET'] = $secret;
        $this->send('POST', '/payment-notification/store?secret='.$secret, $event)->assertOk()->assertContent('OK');
        self::assertSame('', $user->value('planKey'));
        $subscription = ['customerId' => 'owner', 'productId' => 'p1', 'autoRenews' => true];
        foreach (['past_due' => '', 'active' => 'pro'] as $status => $expected) {
            $this->send('POST', '/payment-notification/pay', ['type' => 'updated', 'subscription' => ['status' => $status] + $subscription], signed: true)->assertOk()->assertContent('OK');
            self::assertSame($expected, $user->value('planKey'));
        }
        $this->send('GET', '/'.$id, [], $cookies)->assertOk()->assertJsonPath('props.planKey', 'pro')->assertJsonPath('props.planAutoRenews', true)->assertJsonPath('plan.planKey', 'pro')->assertJsonPath('plan.isExpired', false)->assertJsonPath('plan.autoRenews', true);
        DB::table('users')->where('id', $id)->update(['planExpiresAt' => '2020-01-01T00:00:00.000Z']);
        $this->send('GET', '/me', [], $cookies)->assertOk()->assertJsonPath('plan.isExpired', true)->assertJsonPath('plan.expiresAt', '2020-01-01T00:00:00.000Z');
        $registry->unbond('paymentRecords');
        $this->send('POST', '/'.$id.'/verify-payment/store', ['receipt' => 'valid', 'planKey' => 'app'], $cookies)->assertStatus(503)->assertJsonPath('errorKey', 'user.payment.verificationNotConfigured');
    }

    public function test_password_recovery(): void
    {
        $registry = app(Bonds::class);
        $registry->unbond('email');
        $node = new Process(['node', __DIR__.'/published/password-recovery.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        foreach ($ref as $case) {
            $this->send('POST', $case['path'], $case['input'])->assertStatus($case['statusCode'])->assertExactJson($case['body']);
        }
        $mail = new class implements EmailTransport
        {
            /** @var list<array<string,mixed>> */
            public array $messages = [];

            public function sendMail(array $message): array
            {
                $this->messages[] = $message;

                return [];
            }
        };
        $registry->bond('email', $mail);
        $input = ['email' => 'recover+test@example.test', 'password' => bin2hex(random_bytes(10))];
        $signup = $this->send('POST', '', $input)->assertCreated();
        $id = $signup->json('user.id');
        $cookies = ['token' => $signup->json('accessToken')];
        $this->send('POST', '/forgot-password', ['email' => 'absent@example.test'])->assertOk()->assertExactJson(['success' => true]);
        self::assertCount(0, $mail->messages);
        $_ENV['SITE_ORIGIN'] = $_SERVER['SITE_ORIGIN'] = 'https://site.example.test';
        $_ENV['EMAIL_FROM'] = $_SERVER['EMAIL_FROM'] = 'help@example.test';
        $this->send('POST', '/forgot-password', ['email' => '  '.strtoupper($input['email']).' '])->assertOk()->assertExactJson(['success' => true]);
        self::assertCount(1, $mail->messages);
        $message = $mail->messages[0];
        self::assertSame($input['email'], $message['to']);
        self::assertSame('help@example.test', $message['from']);
        self::assertSame(1, preg_match('/[a-f0-9]{64}/', $message['text'], $matches));
        self::assertArrayHasKey(0, $matches);
        $token = $matches[0] ?? throw new \LogicException('Reset email missing token');
        self::assertStringContainsString('https://site.example.test/reset-password?token='.$token.'&email=recover%2Btest%40example.test', $message['text']);
        self::assertStringContainsString($token, $message['html']);
        $user = DB::table('users')->where('id', $id);
        self::assertSame(hash('sha256', $token), $user->value('passwordResetToken'));
        $this->send('GET', '/me', [], $cookies)->assertJsonMissingPath('props.passwordResetToken');
        $new = bin2hex(random_bytes(12));
        $reset = ['token' => $token, 'password' => $new];
        foreach ([now()->subMinutes(61), now()->addHour()] as $when) {
            $user->update(['passwordResetTokenAt' => $when->toISOString()]);
            $this->send('POST', '/reset-password', $reset)->assertUnauthorized()->assertJsonPath('errorKey', 'user.error.invalidToken');
        }
        $user->update(['passwordResetTokenAt' => now()->toISOString()]);
        $this->send('POST', '/reset-password', $reset)->assertOk()->assertExactJson(['success' => true]);
        self::assertNull(DB::table('users')->where('id', $id)->firstOrFail()->passwordResetToken);
        $this->send('POST', '/reset-password', $reset)->assertUnauthorized();
        $this->send('GET', '/me', [], $cookies)->assertUnauthorized();
        $this->send('POST', '/log-in', $input)->assertForbidden();
        $this->send('POST', '/log-in', ['password' => $new] + $input)->assertOk();

        $this->send('POST', '/forgot-password', ['email' => $input['email']])->assertOk();
        self::assertSame(1, preg_match('/[a-f0-9]{64}/', $mail->messages[1]['text'], $next));
        self::assertArrayHasKey(0, $next);
        $login = ['email' => $input['email'], 'passwordResetToken' => $next[0] ?? throw new \LogicException('Reset email missing token')];
        $this->send('POST', '/log-in', ['password' => $new] + $login)->assertOk();
        $this->send('POST', '/log-in', $login)->assertOk();
        $this->send('POST', '/log-in', $login)->assertForbidden();
    }

    public function test_bonded_http_middleware(): void
    {
        $cors = app(Cors::class);
        $adapter = new HonoCors;
        $cors->setCors($adapter);
        $cors->setCorsFactory($adapter->corsFactory(...));
        config(['cors.allowed_origins' => ['https://client.test']]);
        $req = Request::create('/api/users/me', 'OPTIONS', [], [], [], ['HTTP_ORIGIN' => 'https://client.test', 'HTTP_ACCESS_CONTROL_REQUEST_METHOD' => 'GET']);
        $res = TestResponse::fromBaseResponse($this->kernel->handle($req), $req);
        $res->assertNoContent()->assertHeader('Access-Control-Allow-Origin', 'https://client.test')->assertHeader('Access-Control-Allow-Credentials', 'true');
        $signup = $this->send('POST', '', ['email' => 'cors@example.test', 'password' => bin2hex(random_bytes(12))], [], 'https://client.test')->assertCreated();
        app(CookieParser::class)->setCookieParser(new ExpressCookies);
        $req = Request::create('/api/users/me', 'GET', [], [], [], ['HTTP_COOKIE' => 'token='.$signup->json('accessToken'), 'HTTP_ORIGIN' => 'https://client.test']);
        TestResponse::fromBaseResponse($this->kernel->handle($req), $req)->assertOk()->assertHeader('Access-Control-Allow-Origin', 'https://client.test')->assertJsonPath('user.id', $signup->json('user.id'));
    }

    public function test_user_provisioning_and_public_profiles(): void
    {
        $node = new Process(['node', __DIR__.'/published/user-provisioning.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $users = app(Users::class);
        $shape = static fn (array $r): array => [
            'status' => $r['status'],
            'reason' => $r['reason'] ?? null,
            'errorKey' => $r['errorKey'] ?? null,
            'hasPassword' => $r['hasPassword'] ?? null,
            'username' => $r['props']['username'] ?? null,
            'email' => $r['props']['email'] ?? null,
        ];
        $missing = $users->provisionUser(['props' => []]);
        $badUser = $users->provisionUser(['props' => ['username' => '!bad']]);
        $shortPw = $users->provisionUser(['props' => ['username' => 'alice'], 'password' => 'short']);
        $author = $users->provisionUser(['props' => ['username' => 'editor', 'name' => 'Editorial', 'bio' => 'Newsroom', 'avatar' => 'https://a.test/1.png']]);
        $repeatAuthor = $users->provisionUser(['props' => ['username' => 'editor'], 'password' => 'ignored-password']);
        $withPw = $users->provisionUser(['props' => ['username' => 'svc', 'email' => '  SVC@Example.Test ', 'name' => 'Service'], 'password' => 'strong-password-123']);
        $conflict = $users->provisionUser(['props' => ['username' => 'editor', 'email' => 'svc@example.test']]);
        $profiles = Users::getPublicProfiles([$author['id'], $withPw['id'], $author['id'], 'missing-id']);
        $editorKeys = array_keys($profiles[$author['id']]);
        sort($editorKeys);
        $actual = [
            'missing' => $shape($missing),
            'badUser' => $shape($badUser),
            'shortPw' => $shape($shortPw),
            'author' => $shape($author),
            'repeatAuthor' => $shape($repeatAuthor),
            'sameAuthorId' => $author['id'] === $repeatAuthor['id'],
            'withPw' => $shape($withPw),
            'conflict' => $shape($conflict),
            'profileCount' => count($profiles),
            'editorProfile' => [
                'username' => $profiles[$author['id']]['username'],
                'name' => $profiles[$author['id']]['name'],
                'bio' => $profiles[$author['id']]['bio'],
                'avatar' => $profiles[$author['id']]['avatar'],
                'keys' => $editorKeys,
            ],
            'emptyProfiles' => Users::getPublicProfiles([]),
        ];
        self::assertSame($ref, $actual);
    }
}
