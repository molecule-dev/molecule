<?php

declare(strict_types=1);

namespace Molecule;

use Closure;
use Illuminate\Http\Request;
use Molecule\Catalogs\Locales;
use Symfony\Component\HttpFoundation\Response;

final readonly class AuthLimit
{
    public function __construct(private Bonds $bonds) {}

    /** @param Closure(Request):Response $next */
    public function handle(Request $request, Closure $next, string $scope = 'auth'): Response
    {
        if ($scope !== 'auth') {
            $user = $request->attributes->get('userId');
            abort_unless($request->route('id') === 'me' || $request->route('id') === $user, 403);
            if ($scope === 'email') {
                if (! $request->has('email')) {
                    return $next($request);
                }
                $scope = 'credential-change';
            }
        }
        $limiter = $this->bonds->get('rate-limit');
        if (! $limiter) {
            return $next($request);
        }
        $ip = $request->ip() ?? 'unknown';
        $buckets = ["auth:$scope:ip:$ip" => 60];
        $accounts = $scope !== 'auth' ? [$request->attributes->get('userId')] : [$request->input('username'), $request->input('email')];
        foreach ($accounts as $account) {
            if (is_string($account) && trim($account) !== '') {
                $buckets["auth:$scope:acct:".mb_strtolower(trim($account))] = $scope === '2fa' ? 5 : 10;
            }
        }
        $tightest = null;
        $retry = 0;
        try {
            foreach ($buckets as $key => $max) {
                $result = $limiter->consume($key, 1, ['windowMs' => 900000, 'max' => $max]);
                if (! $tightest || $result['remaining'] < $tightest['remaining']) {
                    $tightest = $result;
                }
                if (! $result['allowed']) {
                    $retry = max($retry, $result['retryAfter'] ?? 1);
                }
            }
        } catch (\Throwable) {
            return $next($request);
        }
        if ($retry) {
            $key = 'user.error.tooManyRequests';
            $message = (new Locales('@molecule/api-locales-user'))->t($key, $request->getLocale());
            $response = response()->json(['error' => $message === $key ? 'Too many attempts. Please wait and try again.' : $message, 'errorKey' => $key], 429, ['Retry-After' => (string) $retry]);
        } else {
            $response = $next($request);
        }
        $request->attributes->set('authLimit', $tightest);

        return $response;
    }
}
