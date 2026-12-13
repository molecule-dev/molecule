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

    private const string SCHEME = "/^[!#$%&'*+.\\-^_`|~0-9A-Za-z]+$/D";

    private function scheme(): string
    {
        $scheme = env('AUTH_SCHEME');

        return is_string($scheme) && preg_match(self::SCHEME, trim($scheme)) ? trim($scheme) : 'Bearer';
    }

    private function cookiesEnabled(): bool
    {
        return strtolower($this->scheme()) === 'bearer';
    }

    private function headerToken(Request $request): ?string
    {
        $authorization = trim($request->headers->get('Authorization') ?? '');
        if (! preg_match('/^([^ ]+) +(.+)$/D', $authorization, $parts)) {
            return null;
        }
        if (! in_array(strtolower($parts[1]), ['bearer', 'token', strtolower($this->scheme())], true)) {
            return null;
        }

        return trim($parts[2]);
    }

    private function allowCookie(Request $request): bool
    {
        if (! $this->cookiesEnabled()) {
            return false;
        }
        $site = strtolower(trim($request->headers->get('Sec-Fetch-Site') ?? ''));
        if ($request->isMethodSafe() || in_array($site, ['', 'none', 'same-origin'], true)) {
            return true;
        }
        $origin = $request->header('Origin');
        if (! $origin || $origin === 'null') {
            return false;
        }
        foreach (['APP_ORIGIN', 'SITE_ORIGIN'] as $key) {
            foreach (explode(',', (string) env($key, '')) as $trusted) {
                if (rtrim(trim($trusted), '/') === $origin) {
                    return true;
                }
            }
        }

        return false;
    }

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
        $response = response()->json($oauth !== null ? ['props' => $user] : ['props' => $user, 'accessToken' => $token, 'user' => $user], $status, ['Authorization' => $this->scheme().' '.$token]);
        if (! $this->cookiesEnabled()) {
            return $response;
        }
        foreach (['token' => $token, 'sessionId' => $id, 'mol_auth' => '1'] as $name => $value) {
            $response->headers->setCookie($this->cookie($name, $value, $expires));
        }

        return $response;
    }

    public function resolve(Request $request): bool
    {
        $request->attributes->remove('authToken');
        $header = $this->headerToken($request);
        $token = $header ?? ($this->allowCookie($request) ? $request->cookie($this->cookieName('token')) : null);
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
        $request->attributes->set('verifiedClaims', $claims);
        if ($header !== null) {
            $request->attributes->set('authToken', $header);
        }
        $request->attributes->set('userId', $claims->userId);
        $request->attributes->set('deviceId', $claims->deviceId);

        return true;
    }

    /** @param Closure(Request): Response $next */
    public function handle(Request $request, Closure $next): Response
    {
        if (! $this->resolve($request)) {
            return response()->json(['error' => 'Unauthorized.', 'errorKey' => 'resource.error.unauthorized'], 401);
        }
        $claims = $request->attributes->get('verifiedClaims');
        $response = $next($request);
        $threshold = (float) env('JWT_REFRESH_TIME', 0) ?: 1800000;
        if (! $response->isSuccessful() || ! isset($claims->iat, $claims->id, $claims->deviceId, $claims->userId) || ! is_numeric($claims->iat) || ! is_string($claims->id) || microtime(true) * 1000 - $claims->iat * 1000 <= $threshold || $response->headers->has('Authorization') || $response->headers->getCookies()) {
            return $response;
        }
        try {
            $payload = (array) $claims;
            unset($payload['exp'],$payload['iat'],$payload['nbf']);
            $expires = time() + Jwt::expiresTime();
            $token = $this->jwt->sign($payload, ['algorithm' => $this->algorithm()], $this->key(true));
            $changed = DB::table('devices')->where(['id' => $claims->deviceId, 'userId' => $claims->userId])->where('expiresAt', '>', time())->update(['updatedAt' => now()->format('Y-m-d\TH:i:s.v\Z'), 'expiresAt' => $expires]);
            if ($changed) {
                $response->headers->set('Authorization', $this->scheme().' '.$token);
                if ($this->cookiesEnabled()) {
                    foreach (['token' => $token, 'sessionId' => $claims->id, 'mol_auth' => '1'] as $name => $value) {
                        $response->headers->setCookie($this->cookie($name, $value, $expires));
                    }
                }
            }
        } catch (\Throwable) {
            // The existing verified session remains valid until its original expiry.
        }

        return $response;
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
