<?php

declare(strict_types=1);

namespace Molecule\Middleware;

use Closure;
use Illuminate\Http\Request;
use Molecule\Bonds;
use Symfony\Component\HttpFoundation\Response;

final readonly class RequestAnalytics
{
    /** @param list<string> $excludePaths
     * @param (Closure():int)|null $clock */
    public function __construct(private Bonds $bonds, private array $excludePaths = ['/health'], private ?Closure $clock = null) {}

    private function now(): int
    {
        return $this->clock ? ($this->clock)() : intdiv(hrtime(true), 1000000);
    }

    /** @param Closure(Request):Response $next */
    public function handle(Request $request, Closure $next): Response
    {
        $path = $request->getPathInfo();
        if (in_array($path, $this->excludePaths, true)) {
            return $next($request);
        }
        $start = $this->now();
        $response = $next($request);
        $method = $request->getMethod();
        try {
            $this->bonds->getAnalytics()->track(['name' => 'api.request', 'properties' => compact('method', 'path') + ['status' => $response->getStatusCode(), 'duration_ms' => $this->now() - $start]]);
        } catch (\Throwable $error) {
            $this->bonds->getLogger()->debug('api.request analytics track failed', compact('error', 'method', 'path'));
        }

        return $response;
    }
}
