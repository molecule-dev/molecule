<?php

declare(strict_types=1);

namespace Molecule;

use Closure;
use Illuminate\Cache\RateLimiter;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

final readonly class RequestGuard
{
    public function __construct(private RateLimiter $limits) {}

    /** @param Closure(Request): Response $next */
    public function handle(Request $request, Closure $next): Response
    {
        $origin = $request->headers->get('Origin');
        if (! $request->isMethodSafe()) {
            $allowed = [...config('cors.allowed_origins', []), $request->getSchemeAndHttpHost()];
            if ($origin !== null && $request->header('Sec-Fetch-Site') !== 'same-origin' && ! in_array($origin, $allowed, true)) {
                return response()->json(['error' => 'Forbidden.', 'errorKey' => 'resource.error.forbidden'], 403);
            }
            if ($request->getContent() !== '' && ! $request->isJson()) {
                return response()->json(['error' => 'Unsupported media type.'], 415);
            }
        }
        $key = 'api:'.hash('sha256', $request->ip().'|'.$request->path());
        $limit = 100;
        $count = $this->limits->hit($key, 60);
        $response = $count > $limit ? response()->json(['error' => 'Too many requests.'], 429) : $next($request);
        $response->headers->set('RateLimit-Limit', (string) $limit);
        $response->headers->set('RateLimit-Remaining', (string) max(0, $limit - $count));
        $response->headers->set('X-Content-Type-Options', 'nosniff');
        $response->headers->set('Cache-Control', 'no-store');

        return $response;
    }
}
