<?php

declare(strict_types=1);

namespace Molecule;

use Closure;
use Illuminate\Cache\RateLimiter;
use Illuminate\Http\Request;
use Molecule\Middleware\Cors;
use Symfony\Component\HttpFoundation\Response;

final readonly class RequestGuard
{
    public function __construct(private RateLimiter $limits, private Bonds $bonds) {}

    /** @param Closure(Request): Response $next */
    public function handle(Request $request, Closure $next): Response
    {
        $origin = $request->headers->get('Origin');
        if (! $request->isMethodSafe()) {
            $allowed = [...config('cors.allowed_origins', []), $request->getSchemeAndHttpHost()];
            $local = in_array(Cors::LOCAL, config('cors.allowed_origins_patterns', []), true) && $origin !== null && preg_match(Cors::LOCAL, $origin);
            if (! $local && $origin !== null && $request->header('Sec-Fetch-Site') !== 'same-origin' && ! in_array($origin, $allowed, true)) {
                return response()->json(['error' => 'Forbidden.', 'errorKey' => 'resource.error.forbidden'], 403);
            }
            if ($request->getContent() !== '' && ! $request->isJson()) {
                return response()->json(['error' => 'Unsupported media type.'], 415);
            }
        }
        if ($this->bonds->isBonded('rate-limit')) {
            $middleware = (new Core\RateLimit($this->bonds))->createRateLimitMiddleware();
            $response = $middleware($request, $next);
        } else {
            $key = 'api:'.hash('sha256', $request->ip() ?? 'unknown');
            $limit = 100;
            $count = $this->limits->hit($key, 60);
            $retry = max(1, $this->limits->availableIn($key));
            $response = $count > $limit ? response()->json(['error' => 'Too many requests. Please try again later.'], 429, ['Retry-After' => (string) $retry]) : $next($request);
            $response->headers->set('RateLimit-Limit', (string) $limit);
            $response->headers->set('RateLimit-Remaining', (string) max(0, $limit - $count));
            $response->headers->set('RateLimit-Reset', (string) (time() + $retry));
        }
        if ($auth = $request->attributes->get('authLimit')) {
            $response->headers->set('RateLimit-Limit', (string) $auth['total']);
            $response->headers->set('RateLimit-Remaining', (string) $auth['remaining']);
            $response->headers->set('RateLimit-Reset', (string) ceil($auth['resetAt'] / 1000));
        }
        $response->headers->set('X-Content-Type-Options', 'nosniff');
        $response->headers->set('Cache-Control', 'no-store');

        return $response;
    }
}
