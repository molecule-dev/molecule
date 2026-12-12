<?php

declare(strict_types=1);

namespace Molecule;

use Closure;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use LogicException;
use Molecule\Core\Jwt;
use Symfony\Component\HttpFoundation\Cookie;
use Symfony\Component\HttpFoundation\Response;
use UnexpectedValueException;

final class Session
{
    public function __construct(private readonly DeviceService $devices, private readonly Jwt $jwt) {}

    private function algorithm(): string
    {
        $algorithm = env('JWT_ALGORITHM', env('JWT_SECRET') ? 'HS256' : 'RS256');
        if (! in_array($algorithm, ['HS256', 'RS256'], true)) {
            throw new LogicException('Unsupported JWT algorithm');
        }

        return $algorithm;
    }

    private function key(bool $sign): string
    {
        $key = $this->algorithm() === 'HS256' ? env('JWT_SECRET') : env($sign ? 'JWT_PRIVATE_KEY' : 'JWT_PUBLIC_KEY');
        if (! is_string($key) || strlen($key) < 32) {
            throw new LogicException('Missing or insecure JWT key');
        }

        return str_replace('\\n', "\n", $key);
    }

    public function cookieName(string $name): string
    {
        return app()->isProduction() && $name !== 'mol_auth' ? '__Host-'.$name : $name;
    }

    public function cookie(string $name, string $value, int $expires): Cookie
    {
        $partitioned = env('MOL_CROSS_SITE_COOKIES') === '1';

        return new Cookie($this->cookieName($name), $value, $expires, '/', null, app()->isProduction() || $partitioned, $name !== 'mol_auth', false, $partitioned ? 'none' : 'lax', $partitioned);
    }

    /** @param array<string,mixed> $user
     * @param array{oauthServer:string,oauthId:string}|null $oauth */
    public function issue(array $user, int $status, ?array $oauth = null): JsonResponse
    {
        $id = (string) Str::uuid();
        $now = time();
        $expires = $now + Jwt::expiresTime();
        $device = $this->devices->register($user['id'], mb_substr(request()->userAgent() ?? '', 0, 512), $expires);
        $payload = ['id' => $id, 'userId' => $user['id'], 'deviceId' => $device, 'iat' => $now] + ($oauth ?? []);
        $token = $this->jwt->sign($payload, ['algorithm' => $this->algorithm()], $this->key(true));
        $response = response()->json($oauth !== null ? ['props' => $user] : ['props' => $user, 'accessToken' => $token, 'user' => $user], $status, ['Authorization' => 'Bearer '.$token]);
        foreach (['token' => $token, 'sessionId' => $id, 'mol_auth' => '1'] as $name => $value) {
            $response->headers->setCookie($this->cookie($name, $value, $expires));
        }

        return $response;
    }

    public function resolve(Request $request): bool
    {
        $token = $request->bearerToken() ?? $request->cookie($this->cookieName('token'));
        if (! is_string($token) || $token === '') {
            return false;
        }
        try {
            $claims = (object) $this->jwt->verify($token, ['algorithms' => [$this->algorithm()]], $this->key(false));
        } catch (UnexpectedValueException) {
            return false;
        }
        if (! Str::isUuid($claims->userId ?? null) || ! Str::isUuid($claims->deviceId ?? null) || ! isset($claims->exp)) {
            return false;
        }
        if (! DB::table('devices')->where(['id' => $claims->deviceId, 'userId' => $claims->userId])->where('expiresAt', '>', time())->exists()) {
            return false;
        }
        $request->attributes->set('userId', $claims->userId);
        $request->attributes->set('deviceId', $claims->deviceId);

        return true;
    }

    /** @param Closure(Request): Response $next */
    public function handle(Request $request, Closure $next): Response
    {
        return $this->resolve($request) ? $next($request) : response()->json(['error' => 'Unauthorized.', 'errorKey' => 'resource.error.unauthorized'], 401);
    }

    public function revoke(Request $request): JsonResponse
    {
        if ($this->resolve($request)) {
            $this->devices->delete($request->attributes->get('deviceId'));
        }
        $response = response()->json(['success' => true]);
        foreach (['token', 'sessionId', 'mol_auth'] as $name) {
            $response->headers->setCookie($this->cookie($name, '', 1));
            if ($name !== $this->cookieName($name)) {
                $response->headers->clearCookie($name);
            }
        }

        return $response;
    }
}
