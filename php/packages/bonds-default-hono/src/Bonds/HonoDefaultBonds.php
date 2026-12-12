<?php

declare(strict_types=1);

namespace Molecule\Bonds;

use Illuminate\Database\Connection;
use InvalidArgumentException;
use Molecule\Bonds;
use Molecule\Contracts\EmailTransport;
use Molecule\Core\Config;
use Molecule\Core\Database;
use Molecule\Core\DataStore;
use Molecule\Core\Jwt;
use Molecule\Core\Password;
use Molecule\Core\RateLimit;
use Molecule\DeviceService;
use Molecule\Emails;
use Molecule\Middleware\BodyParser;
use Molecule\Middleware\CookieParser;
use Molecule\Middleware\Cors;
use Molecule\Middleware\HonoBodyParser;
use Molecule\Middleware\HonoCookies;
use Molecule\Middleware\HonoCors;
use Molecule\Providers\EmailCapture;
use Molecule\Providers\EnvConfig;
use Molecule\Providers\MemoryRateLimit;
use Molecule\Providers\Scrypt;
use Molecule\Providers\WebCryptoJwt;
use Molecule\Server\HonoResourceResponse;
use Molecule\Server\HonoResourceRouter;
use Ramsey\Uuid\Uuid;
use Symfony\Component\HttpFoundation\Request;
use Throwable;

final class HonoDefaultBonds
{
    /**
     * @param  array{
     *   pool?:Connection,
     *   store?:DataStore,
     *   env:array<string,string|null>,
     *   email?:EmailTransport,
     *   rateLimit?:object
     * }  $options
     */
    public static function setupDefaultBonds(Bonds $bonds, array $options): void
    {
        $hasPool = isset($options['pool']);
        $hasStore = isset($options['store']);
        if ($hasPool !== $hasStore) {
            throw new InvalidArgumentException('Provide the database pool and store together.');
        }
        $env = $options['env'];
        $jwtSecret = $env['JWT_HMAC_SECRET'] ?? '';
        if ($jwtSecret === '') {
            throw new InvalidArgumentException('JWT_HMAC_SECRET is required for the Hono API.');
        }

        $jwt = new WebCryptoJwt($jwtSecret);
        $cookieAdapter = new HonoCookies;
        $sessionSecret = isset($env['SESSION_SECRET']) && $env['SESSION_SECRET'] !== '' ? $env['SESSION_SECRET'] : null;
        $innerCookieParser = $cookieAdapter->cookieParserFactory($sessionSecret);
        $cookies = static function (Request $req, mixed $res, callable $next) use ($innerCookieParser, $sessionSecret) {
            if (! $req->attributes->has('signedCookies')) {
                $req->attributes->set('secret', $sessionSecret);
            }

            return $innerCookieParser($req, $res, $next);
        };
        $corsAdapter = new HonoCors;
        $cors = $corsAdapter->corsFactory(Cors::createDefaultCorsOptions($env));

        $cleanEnv = [];
        foreach ($env as $k => $v) {
            if (is_string($v)) {
                $cleanEnv[$k] = $v;
            }
        }
        (new Config($bonds))->setProvider(new EnvConfig($cleanEnv));
        if (isset($options['pool'], $options['store'])) {
            $db = new Database($bonds);
            $db->setPool($options['pool']);
            $db->setStore($options['store']);
        }
        (new Jwt($bonds))->setProvider($jwt);
        (new Password($bonds))->setProvider(new Scrypt);
        (new RateLimit($bonds))->setProvider($options['rateLimit'] ?? new MemoryRateLimit);
        (new Emails($bonds))->setTransport($options['email'] ?? new EmailCapture($bonds));
        $bonds->bond('device', new DeviceService($bonds));

        $bodyAdapter = new HonoBodyParser;
        $bodyParser = new BodyParser($bonds);
        $bodyParser->setBodyParser($bodyAdapter);
        $bodyParser->setJsonParserFactory($bodyAdapter->jsonParserFactory(...));

        $cookieParser = new CookieParser($bonds);
        $cookieParser->setCookieParser($cookies);
        $cookieParser->setCookieParserFactory($cookieAdapter->cookieParserFactory(...));

        $corsRegistry = new Cors($bonds);
        $corsRegistry->setCors($cors);
        $corsRegistry->setCorsFactory($corsAdapter->corsFactory(...));
    }

    /** @param array<string,mixed> $options */
    public static function mountDefaultRoutes(HonoResourceRouter $router, Bonds $bonds, array $options = []): void
    {
        $jwt = new Jwt($bonds);
        $password = new Password($bonds);
        $store = static fn (): DataStore => (new Database($bonds))->getStore();

        $router->use(static function (Request $req, HonoResourceResponse $res, callable $next) use ($jwt, $store) {
            $token = self::extractToken($req);
            if ($token !== null) {
                try {
                    $claims = $jwt->verify($token);
                    $userId = is_string($claims['userId'] ?? null) ? $claims['userId'] : null;
                    $deviceId = is_string($claims['deviceId'] ?? null) ? $claims['deviceId'] : null;
                    if ($userId !== null && $deviceId !== null) {
                        $device = $store()->findOne('devices', [
                            ['field' => 'id', 'operator' => '=', 'value' => $deviceId],
                            ['field' => 'userId', 'operator' => '=', 'value' => $userId],
                        ]);
                        if ($device !== null && (int) ($device['expiresAt'] ?? 0) > time()) {
                            $res->locals['session'] = [
                                'id' => $claims['id'] ?? $deviceId,
                                'userId' => $userId,
                                'deviceId' => $deviceId,
                            ];
                        }
                    }
                } catch (Throwable) {
                }
            }

            return $next();
        });

        $issueSession = static function (array $user, Request $req, HonoResourceResponse $res, int $status) use ($jwt, $store): void {
            $sessionId = Uuid::uuid4()->toString();
            $deviceId = Uuid::uuid4()->toString();
            $now = gmdate('Y-m-d\TH:i:s.v\Z');
            $expiresAt = time() + Jwt::expiresTime();
            $store()->create('devices', [
                'id' => $deviceId,
                'userId' => $user['id'],
                'name' => substr((string) ($req->headers->get('user-agent') ?? ''), 0, 512),
                'expiresAt' => $expiresAt,
                'createdAt' => $now,
                'updatedAt' => $now,
            ]);
            $token = $jwt->sign([
                'id' => $sessionId,
                'userId' => $user['id'],
                'deviceId' => $deviceId,
            ]);
            $publicUser = self::publicUser($user);
            $res->setHeader('authorization', 'Bearer '.$token);
            $res->cookie('token', $token, ['httpOnly' => true, 'sameSite' => 'lax', 'path' => '/', 'maxAge' => Jwt::expiresTime() * 1000]);
            $res->cookie('sessionId', $sessionId, ['httpOnly' => true, 'sameSite' => 'lax', 'path' => '/', 'maxAge' => Jwt::expiresTime() * 1000]);
            $res->cookie('mol_auth', '1', ['httpOnly' => false, 'sameSite' => 'lax', 'path' => '/', 'maxAge' => Jwt::expiresTime() * 1000]);
            $res->status($status)->json([
                'props' => $publicUser,
                'user' => $publicUser,
                'accessToken' => $token,
            ]);
        };

        $router->post('/users', static function (Request $req, HonoResourceResponse $res) use ($password, $store, $issueSession): void {
            $body = self::bodyArray($req);
            $email = is_string($body['email'] ?? null) ? strtolower(trim($body['email'])) : null;
            $username = is_string($body['username'] ?? null) ? trim($body['username']) : null;
            $pass = is_string($body['password'] ?? null) ? $body['password'] : '';
            if (($email === null || $email === '') && ($username === null || $username === '')) {
                $res->status(400)->json(['error' => 'Email or username is required.']);

                return;
            }
            if ($pass === '') {
                $res->status(400)->json(['error' => 'Password is required.']);

                return;
            }
            $id = Uuid::uuid4()->toString();
            $now = gmdate('Y-m-d\TH:i:s.v\Z');
            $record = [
                'id' => $id,
                'email' => $email,
                'username' => $username,
                'name' => is_string($body['name'] ?? null) ? $body['name'] : null,
                'passwordHash' => $password->hash($pass),
                'createdAt' => $now,
                'updatedAt' => $now,
            ];
            $store()->create('users', $record);
            $issueSession($record, $req, $res, 201);
        });

        $router->post('/users/log-in', static function (Request $req, HonoResourceResponse $res) use ($password, $store, $issueSession): void {
            $body = self::bodyArray($req);
            $email = is_string($body['email'] ?? null) ? strtolower(trim($body['email'])) : null;
            $username = is_string($body['username'] ?? null) ? trim($body['username']) : null;
            $pass = is_string($body['password'] ?? null) ? $body['password'] : '';
            $user = null;
            if ($email !== null && $email !== '') {
                $user = $store()->findOne('users', [['field' => 'email', 'operator' => '=', 'value' => $email]]);
            } elseif ($username !== null && $username !== '') {
                $user = $store()->findOne('users', [['field' => 'username', 'operator' => '=', 'value' => $username]]);
            }
            if ($user === null || ! is_string($user['passwordHash'] ?? null) || ! $password->compare($pass, $user['passwordHash'])) {
                $res->status(403)->json(['error' => 'Invalid credentials.']);

                return;
            }
            $issueSession($user, $req, $res, 200);
        });

        $router->post('/users/logout', static function (Request $req, HonoResourceResponse $res) use ($store): void {
            $session = self::session($res);
            if ($session !== null) {
                $store()->deleteById('devices', $session['deviceId']);
            }
            foreach (['token', 'sessionId', 'mol_auth'] as $name) {
                $res->clearCookie($name, ['path' => '/']);
            }
            $res->status(200)->json(['success' => true]);
        });

        $router->get('/users/me', static function (Request $req, HonoResourceResponse $res) use ($store): void {
            $session = self::session($res);
            if ($session === null) {
                $res->status(401)->json(['error' => 'Unauthorized.']);

                return;
            }
            $user = $store()->findById('users', $session['userId']);
            if ($user === null) {
                $res->status(401)->json(['error' => 'Unauthorized.']);

                return;
            }
            $res->status(200)->json(['props' => self::publicUser($user)]);
        });

        $router->get('/users/:id', static function (Request $req, HonoResourceResponse $res) use ($store): void {
            $session = self::session($res);
            $id = self::param($req, 'id');
            if ($session === null || $session['userId'] !== $id) {
                $res->status(401)->json(['error' => 'Unauthorized.']);

                return;
            }
            $user = $store()->findById('users', $id);
            if ($user === null) {
                $res->status(404)->json(['error' => 'Not found.']);

                return;
            }
            $res->status(200)->json(['props' => self::publicUser($user)]);
        });

        $router->patch('/users/:id', static function (Request $req, HonoResourceResponse $res) use ($store): void {
            $session = self::session($res);
            $id = self::param($req, 'id');
            if ($session === null || $session['userId'] !== $id) {
                $res->status(401)->json(['error' => 'Unauthorized.']);

                return;
            }
            $body = self::bodyArray($req);
            $updates = ['updatedAt' => gmdate('Y-m-d\TH:i:s.v\Z')];
            foreach (['name', 'username', 'email'] as $field) {
                if (array_key_exists($field, $body) && is_string($body[$field])) {
                    $updates[$field] = $field === 'email' ? strtolower(trim($body[$field])) : trim($body[$field]);
                }
            }
            $store()->updateById('users', $id, $updates);
            $user = $store()->findById('users', $id);
            $res->status(200)->json(['props' => $user !== null ? self::publicUser($user) : null]);
        });

        $router->patch('/users/:id/password', static function (Request $req, HonoResourceResponse $res) use ($password, $store): void {
            $session = self::session($res);
            $id = self::param($req, 'id');
            if ($session === null || $session['userId'] !== $id) {
                $res->status(401)->json(['error' => 'Unauthorized.']);

                return;
            }
            $body = self::bodyArray($req);
            $current = is_string($body['currentPassword'] ?? null) ? $body['currentPassword'] : (is_string($body['password'] ?? null) ? $body['password'] : '');
            $nextPass = is_string($body['newPassword'] ?? null) ? $body['newPassword'] : '';
            $user = $store()->findById('users', $id);
            if ($user === null || ! is_string($user['passwordHash'] ?? null) || ! $password->compare($current, $user['passwordHash'])) {
                $res->status(403)->json(['error' => 'Invalid password.']);

                return;
            }
            $store()->updateById('users', $id, [
                'passwordHash' => $password->hash($nextPass),
                'updatedAt' => gmdate('Y-m-d\TH:i:s.v\Z'),
            ]);
            $updated = $store()->findById('users', $id);
            $res->status(200)->json(['props' => $updated !== null ? self::publicUser($updated) : null]);
        });

        $router->delete('/users/:id', static function (Request $req, HonoResourceResponse $res) use ($store): void {
            $session = self::session($res);
            $id = self::param($req, 'id');
            if ($session === null || $session['userId'] !== $id) {
                $res->status(401)->json(['error' => 'Unauthorized.']);

                return;
            }
            $store()->deleteMany('devices', [['field' => 'userId', 'operator' => '=', 'value' => $id]]);
            $store()->deleteById('users', $id);
            foreach (['token', 'sessionId', 'mol_auth'] as $name) {
                $res->clearCookie($name, ['path' => '/']);
            }
            $res->status(200)->json(['success' => true]);
        });

        $router->get('/devices', static function (Request $req, HonoResourceResponse $res) use ($store): void {
            $session = self::session($res);
            if ($session === null) {
                $res->status(401)->json(['error' => 'Unauthorized.']);

                return;
            }
            $devices = $store()->findMany('devices', [
                'where' => [['field' => 'userId', 'operator' => '=', 'value' => $session['userId']]],
            ]);
            $res->status(200)->json(['props' => $devices]);
        });

        $router->delete('/devices/:id', static function (Request $req, HonoResourceResponse $res) use ($store): void {
            $session = self::session($res);
            if ($session === null) {
                $res->status(401)->json(['error' => 'Unauthorized.']);

                return;
            }
            $id = self::param($req, 'id');
            $device = $store()->findById('devices', $id);
            if ($device === null || ($device['userId'] ?? null) !== $session['userId']) {
                $res->status(404)->json(['error' => 'Not found.']);

                return;
            }
            $store()->deleteById('devices', $id);
            $res->status(200)->json(['success' => true]);
        });
    }

    /** @return array{id:string,userId:string,deviceId:string}|null */
    private static function session(HonoResourceResponse $res): ?array
    {
        $session = $res->locals['session'] ?? null;
        if (! is_array($session) || ! is_string($session['userId'] ?? null) || ! is_string($session['deviceId'] ?? null)) {
            return null;
        }

        return [
            'id' => is_string($session['id'] ?? null) ? $session['id'] : $session['deviceId'],
            'userId' => $session['userId'],
            'deviceId' => $session['deviceId'],
        ];
    }

    /** @return array<string,mixed> */
    private static function bodyArray(Request $req): array
    {
        $body = $req->attributes->get('body');
        if (is_object($body)) {
            return (array) $body;
        }

        return is_array($body) ? $body : $req->request->all();
    }

    private static function param(Request $req, string $name): string
    {
        $params = $req->attributes->get('params', []);

        return is_array($params) && isset($params[$name]) && is_scalar($params[$name]) ? (string) $params[$name] : '';
    }

    private static function extractToken(Request $req): ?string
    {
        $auth = trim((string) ($req->headers->get('authorization') ?? ''));
        if (preg_match('/^(?:Bearer|Token)\s+(.+)$/iD', $auth, $m) === 1) {
            return trim($m[1]);
        }
        $cookie = $req->cookies->get('token');

        return is_string($cookie) && $cookie !== '' ? $cookie : null;
    }

    /**
     * @param  array<string,mixed>  $user
     * @return array<string,mixed>
     */
    private static function publicUser(array $user): array
    {
        unset($user['passwordHash'], $user['twoFactorSecret'], $user['pendingTwoFactorSecret'], $user['passwordResetToken']);

        return $user;
    }
}
