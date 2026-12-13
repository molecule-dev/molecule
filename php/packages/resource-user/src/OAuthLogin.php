<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Molecule\Catalogs\Locales;
use Symfony\Component\HttpFoundation\Response;

final readonly class OAuthLogin
{
    public function __construct(private Bonds $bonds, private Session $session, private DeviceService $devices) {}

    private function error(string $name, int $status, string $server = ''): JsonResponse
    {
        $key = 'user.error.'.$name;
        $message = (new Locales('@molecule/api-locales-user'))->t($key, request()->getLocale(), compact('server'));
        $body = ['error' => $message, 'errorKey' => $key];
        if ($name === 'twoFactorRequiresPassword') {
            $body['twoFactorRequired'] = true;
        }

        return response()->json($body, $status);
    }

    private function path(mixed $path): string
    {
        return is_string($path) && str_starts_with($path, '/') && ! str_starts_with($path, '//') && ! str_contains($path, '\\') && ! preg_match('/[\x00-\x1f]/', $path) ? $path : '';
    }

    private function base64url(string $bytes): string
    {
        return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
    }

    public function authorize(Request $request, string $provider): Response
    {
        $target = $this->bonds->get('oauth', $provider);
        if (! is_object($target) || ! is_callable([$target, 'getAuthorizeUrl'])) {
            return $this->error('oauthServerNotConfigured', 404, $provider);
        }
        $state = bin2hex(random_bytes(32));
        $verifier = $this->base64url(random_bytes(32));
        $redirect = $this->path($request->query('redirect_to'));
        $params = ['state' => $state, 'codeChallenge' => $this->base64url(hash('sha256', $verifier, true)), 'codeChallengeMethod' => 'S256'];
        if ($origin = env('APP_ORIGIN')) {
            $params['redirectUri'] = $origin.$redirect;
        }
        $url = $target->getAuthorizeUrl($params);
        $response = $url ? response('', 302, ['Location' => $url]) : $this->error('oauthServerNotConfigured', 503, $provider);
        foreach (['oauth_state' => $state, 'oauth_verifier' => $verifier, 'oauth_redirect' => $redirect] as $key => $value) {
            $response->headers->setCookie($this->session->cookie($key, $value, time() + 300));
        }

        return $response;
    }

    public function login(Request $request): JsonResponse
    {
        $server = $request->input('server');
        $code = $request->input('code');
        if (! is_string($server) || $server === '' || ! is_string($code) || $code === '') {
            return $this->error('badRequest', 400);
        }
        $state = $request->input('state');
        $cookie = $request->cookie($this->session->cookieName('oauth_state'));
        $target = $this->bonds->get('oauth', $server);
        $required = env('OAUTH_REQUIRE_STATE', true) !== false;
        $clear = $required ? ['oauth_state'] : [];
        if ($required && (! is_string($state) || $state === '' || ! is_string($cookie) || ! hash_equals($cookie, $state))) {
            $response = $this->error('oauthStateMismatch', 403);
        } else {
            $clear[] = 'oauth_verifier';
            if (! $target) {
                $response = $this->error('oauthServerNotConfigured', 400, $server);
            } else {
                $clear[] = 'oauth_redirect';
                $verifier = $request->cookie($this->session->cookieName('oauth_verifier')) ?? $request->input('codeVerifier');
                $path = $this->path($request->cookie($this->session->cookieName('oauth_redirect')));
                $origin = env('APP_ORIGIN');
                try {
                    $profile = $target->verify($code, is_string($verifier) ? $verifier : null, $origin ? $origin.$path : null);
                    if (empty($profile['oauthId']) || ($profile['oauthServer'] ?? null) !== $server) {
                        $response = $this->error('oauthVerificationFailed', 403);
                    } else {
                        $response = DB::transaction(fn () => $this->authenticate($profile));
                    }
                } catch (UniqueConstraintViolationException) {
                    $response = $this->error('oauthEmailCollision', 409);
                } catch (\Throwable) {
                    $response = $this->error('oauthLoginFailed', 500);
                }
            }
        }
        foreach ($clear as $name) {
            $response->headers->setCookie($this->session->cookie($name, '', 1));
            if ($this->session->cookieName($name) !== $name) {
                $response->headers->clearCookie($name);
            }
        }

        return $response;
    }

    /** @param array<string,mixed> $profile */
    private function authenticate(array $profile): JsonResponse
    {
        $identity = ['oauthServer' => $profile['oauthServer'], 'oauthId' => $profile['oauthId']];
        $email = mb_strtolower(trim($profile['email'] ?? '')) ?: null;
        $verified = $email !== null && ($profile['emailVerified'] ?? false) === true;
        $data = json_encode($profile['oauthData'] ?? null, JSON_THROW_ON_ERROR);
        $user = DB::table('users')->where($identity)->lockForUpdate()->first();
        $now = now()->format('Y-m-d\TH:i:s.v\Z');
        if (! $user && $email) {
            $existing = DB::table('users')->where('email', $email)->lockForUpdate()->first();
            if ($existing) {
                if (! $verified || $existing->emailVerified) {
                    return $this->error('oauthEmailCollision', 409);
                }
                $id = $existing->id;
                DB::table('users')->where('id', $id)->update($identity + ['emailVerified' => true, 'oauthData' => $data, 'passwordHash' => '', 'passwordResetToken' => null, 'passwordResetTokenAt' => null, 'twoFactorSecret' => null, 'pendingTwoFactorSecret' => null, 'lastTwoFactorTimeStep' => null, 'updatedAt' => $now]);
                $this->devices->deleteByUserId($id);
                $user = DB::table('users')->where('id', $id)->firstOrFail();
            }
        }
        $name = mb_substr(($profile['name'] ?? '') ?: explode('@', $email ?? '')[0], 0, 255);
        $bio = isset($profile['bio']) ? mb_substr($profile['bio'], 0, 1000) : null;
        if (! $user) {
            $id = (string) Str::uuid();
            $sanitize = static fn (string $input) => substr(ltrim(preg_replace('/[^a-zA-Z0-9_.-]/', '', $input) ?? '', '_.-'), 0, 255);
            $base = $sanitize(explode('@', $profile['username'] ?? '')[0]) ?: $sanitize($identity['oauthId']) ?: 'user'.substr($id, 0, 8);
            $username = $base;
            for ($i = 1; $i <= 20 && DB::table('users')->where('username', $username)->exists(); $i++) {
                $suffix = $i <= 10 ? (string) ($i + 1) : substr($id, 0, 8).$i;
                $username = substr($base, 0, 255 - strlen($suffix)).$suffix;
            }
            DB::table('users')->insert($identity + compact('id', 'name', 'email', 'bio', 'username') + ['oauthData' => $data, 'emailVerified' => $verified, 'passwordHash' => '', 'createdAt' => $now, 'updatedAt' => $now]);
        } else {
            if ($user->twoFactorSecret) {
                return $this->error('twoFactorRequiresPassword', 403);
            }
            $id = $user->id;
            $changes = [];
            if (! $user->name && $name !== '') {
                $changes['name'] = $name;
            }
            if (! $user->bio && $bio) {
                $changes['bio'] = $bio;
            }
            if ($verified && (! $user->email && ! DB::table('users')->where('email', $email)->exists() || $user->email === $email && ! $user->emailVerified)) {
                $changes += ['email' => $email, 'emailVerified' => true];
            }
            if ($changes) {
                DB::table('users')->where('id', $id)->update($changes + ['updatedAt' => $now]);
            }
        }
        $props = (array) DB::table('users')->where('id', $id)->firstOrFail(['id', 'email', 'emailVerified', 'username', 'name', 'bio', 'avatar', 'oauthServer', 'createdAt', 'updatedAt']);
        $props['emailVerified'] = (bool) $props['emailVerified'];

        return $this->session->issue($props, 200, $identity);
    }
}
