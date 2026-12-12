<?php

declare(strict_types=1);

namespace Molecule\Core;

use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Response;
use Throwable;

/** @phpstan-type Result array{allowed:bool,total:int,remaining:int,resetAt:int,retryAfter?:int} */
final readonly class RateLimit extends Service
{
    protected function category(): string
    {
        return 'rate-limit';
    }

    protected function missing(): string
    {
        return "Rate-limit provider not configured. Bond one first using bond('rate-limit', provider).";
    }

    /** @return Result */
    public function check(string $key): array
    {
        return $this->forward('check', $key);
    }

    /** @param array{windowMs?:int,max?:int}|null $options
     * @return Result */
    public function consume(string $key, int|float $cost = 1, ?array $options = null): array
    {
        return $options === null ? $this->forward('consume', $key, $cost) : $this->forward('consume', $key, $cost, $options);
    }

    public function reset(string $key): void
    {
        $this->forward('reset', $key);
    }

    public function getRemaining(string $key): int
    {
        return $this->forward('getRemaining', $key);
    }

    public function refund(string $key, int|float $cost = 1): void
    {
        $this->forward('refund', $key, $cost);
    }

    /** @param array{windowMs?:int,max?:int,keyPrefix?:string} $options */
    public function configure(array $options): void
    {
        $this->forward('configure', $options);
    }

    /** @param array{windowMs?:int,max?:int,keyPrefix?:string,skipFailedRequests?:bool,skipSuccessfulRequests?:bool}|null $options
     * @return Closure(Request,Closure(Request):Response):Response */
    public function createRateLimitMiddleware(?array $options = null): Closure
    {
        return function (Request $request, Closure $next) use ($options): Response {
            $key = ($options['keyPrefix'] ?? '').($request->ip() ?? 'unknown');
            $limits = $options === null ? null : array_intersect_key($options, ['windowMs' => 1, 'max' => 1]);
            $result = $this->consume($key, 1, $limits);
            if (! $result['allowed']) {
                $response = new JsonResponse(['error' => 'Too many requests. Please try again later.'], 429, ['Retry-After' => (string) ($result['retryAfter'] ?? 1)]);
            } else {
                $response = $next($request);
                if ($options[$response->getStatusCode() >= 400 ? 'skipFailedRequests' : 'skipSuccessfulRequests'] ?? false) {
                    try {
                        $this->refund($key);
                    } catch (Throwable) {
                        error_log('Rate limit refund failed.');
                    }
                }
            }
            $response->headers->set('RateLimit-Limit', (string) $result['total']);
            $response->headers->set('RateLimit-Remaining', (string) $result['remaining']);
            $response->headers->set('RateLimit-Reset', (string) ceil($result['resetAt'] / 1000));

            return $response;
        };
    }
}
