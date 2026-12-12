<?php

declare(strict_types=1);

namespace Molecule\Middleware;

use Closure;
use LogicException;
use Molecule\Bonds;

final readonly class CookieParser
{
    private const KEY = 'middleware:cookie-parser';

    public function __construct(private Bonds $bonds) {}

    public function setCookieParser(callable $handler): void
    {
        $this->bonds->bond(self::KEY, Closure::fromCallable($handler));
    }

    public function hasCookieParser(): bool
    {
        return $this->bonds->isBonded(self::KEY);
    }

    public function getCookieParser(): callable
    {
        return $this->bonds->get(self::KEY) ?? throw new LogicException('No cookie parser implementation has been bonded. Install a cookie parser bond (e.g., @molecule/api-middleware-cookie-parser-express).');
    }

    public function cookieParser(mixed $request, mixed $response, callable $next): mixed
    {
        return ($this->getCookieParser())($request, $response, $next);
    }

    public function setCookieParserFactory(callable $factory): void
    {
        $this->bonds->bond(self::KEY.':factory', Closure::fromCallable($factory));
    }

    public function getCookieParserFactory(): ?callable
    {
        return $this->bonds->get(self::KEY.':factory');
    }

    /**
     * @param list<string>|string|null $secret
     * @param array<string,mixed>|null $options */
    public function createCookieParserMiddleware(string|array|null $secret = null, ?array $options = null): callable
    {
        $factory = $this->getCookieParserFactory() ?? throw new LogicException('No cookie parser factory has been bonded. Install a cookie parser bond (e.g., @molecule/api-middleware-cookie-parser-express).');

        return $factory($secret, $options);
    }
}
