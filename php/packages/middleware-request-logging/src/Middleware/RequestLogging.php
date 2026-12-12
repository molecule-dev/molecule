<?php

declare(strict_types=1);

namespace Molecule\Middleware;

use Closure;
use Illuminate\Http\Request;
use Molecule\Bonds;
use Symfony\Component\HttpFoundation\Response;

final readonly class RequestLogging
{
    /** @param list<string> $excludePaths
     * @param array<string,mixed> $baseFields
     * @param (Closure(Request,Response):array<string,mixed>)|null $resolveFields
     * @param (Closure():int)|null $clock */
    public function __construct(private Bonds $bonds, private array $excludePaths = ['/health'], private array $baseFields = [], private ?Closure $resolveFields = null, private ?Closure $clock = null) {}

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
        $status = $response->getStatusCode();
        $record = array_replace(['event' => 'http.request', 'method' => $request->getMethod(), 'path' => $path, 'status' => $status, 'duration_ms' => $this->now() - $start], $this->baseFields);
        if ($this->resolveFields) {
            try {
                $record = array_replace($record, ($this->resolveFields)($request, $response));
            } catch (\Throwable) {
            }
        }
        $level = $status >= 500 ? 'error' : ($status >= 400 ? 'warn' : 'info');
        $this->bonds->getLogger()->$level('http.request', $record);

        return $response;
    }
}
