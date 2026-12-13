<?php

declare(strict_types=1);

namespace Molecule;

use Closure;
use Illuminate\Http\Middleware\HandleCors;
use Illuminate\Http\Request;
use Molecule\Middleware\CookieParser;
use Molecule\Middleware\Cors;
use Symfony\Component\HttpFoundation\Response;

final readonly class HttpMiddleware
{
    public function __construct(private CookieParser $cookies, private Cors $cors, private HandleCors $fallback) {}

    /** @param Closure(Request):Response $next */
    public function handle(Request $request, Closure $next): Response
    {
        if (! $request->is('api/*')) {
            return $next($request);
        }
        $dispatch = function (Request $req) use ($next): Response {
            if (! $this->cookies->hasCookieParser() || ! $req->headers->has('cookie')) {
                return $next($req);
            }

            return $this->cookies->cookieParser($req, new Response, static fn () => $next($req));
        };
        if (! $this->cors->hasCors()) {
            return $this->fallback->handle($request, $dispatch);
        }
        $options = ['origin' => [...config('cors.allowed_origins', []), ...config('cors.allowed_origins_patterns', [])], 'credentials' => true, 'exposedHeaders' => implode(', ', config('cors.exposed_headers', []))];
        $handler = $this->cors->createCorsMiddleware($options);
        $headers = new Response;
        $result = null;
        $handler($request, $headers, static function () use (&$result, $request, $dispatch) {
            $result = $dispatch($request);
        });
        if (! $result) {
            return $headers;
        }
        foreach ($headers->headers->all() as $key => $values) {
            if (str_starts_with($key, 'access-control-')) {
                $result->headers->set($key, array_filter($values, 'is_string'));
            }
        }
        if ($headers->getVary()) {
            $result->setVary(array_unique([...$result->getVary(), ...$headers->getVary()]));
        }

        return $result;
    }
}
