<?php

declare(strict_types=1);

namespace Molecule\Middleware;

use Closure;
use InvalidArgumentException;
use Symfony\Component\HttpFoundation\Request;

abstract class CookieAdapter
{
    abstract protected function stripsQuotes(): bool;

    /** @param string|list<string>|null $secret
     * @param array{decode?:callable}|null $options */
    public function cookieParserFactory(#[\SensitiveParameter] string|array|null $secret = null, ?array $options = null): Closure
    {
        $keys = is_string($secret) ? [$secret] : ($secret ?? []);
        if ($secret !== null && (! $keys || in_array('', $keys, true))) {
            throw new InvalidArgumentException('Cookie signing secrets must be nonempty'.($this->stripsQuotes() ? '' : '.'));
        }

        return function (Request $request, mixed $response, callable $next) use ($keys, $options) {
            if ($request->attributes->has('signedCookies')) {
                return $next();
            }
            $plain = $signed = [];
            foreach (explode(';', $request->headers->get('cookie') ?? '') as $pair) {
                if (! str_contains($pair, '=')) {
                    continue;
                }
                [$name,$value] = array_map(static fn (string $s) => trim($s, " \t"), explode('=', $pair, 2));
                if (array_key_exists($name, $plain) || array_key_exists($name, $signed)) {
                    continue;
                }
                if ($this->stripsQuotes() && str_starts_with($value, '"') && str_ends_with($value, '"')) {
                    $value = substr($value, 1, -1);
                }
                try {
                    if (isset($options['decode'])) {
                        $value = $options['decode']($value);
                    } elseif (! preg_match('/%(?![\da-fA-F]{2})/', $value) && preg_match('//u', rawurldecode($value))) {
                        $value = rawurldecode($value);
                    }
                } catch (\Throwable) {
                }
                if ($keys && str_starts_with($value, 's:')) {
                    $signed[$name] = false;
                    $split = strrpos($value, '.');
                    if ($split === false || $split < 2) {
                        continue;
                    }
                    $unsigned = substr($value, 2, $split - 2);
                    foreach ($keys as $key) {
                        if ($this->verifyCookie($unsigned, substr($value, $split + 1), $key)) {
                            $signed[$name] = self::jsonCookie($unsigned);
                            break;
                        }
                    }
                } else {
                    $plain[$name] = self::jsonCookie($value);
                }
            }
            $request->attributes->set('signedCookies', $signed);
            $request->cookies->replace($plain);

            return $next();
        };
    }

    private static function jsonCookie(string $value): mixed
    {
        if (! str_starts_with($value, 'j:')) {
            return $value;
        }
        $parsed = json_decode(substr($value, 2), true);

        return in_array($parsed, [false, null, 0, 0.0, ''], true) ? $value : $parsed;
    }

    protected static function signature(string $value, #[\SensitiveParameter] string $secret): string
    {
        return rtrim(base64_encode(hash_hmac('sha256', $value, $secret, true)), '=');
    }

    public function verifyCookie(string $value, string $signature, #[\SensitiveParameter] string $secret): bool
    {
        return hash_equals(self::signature($value, $secret), $signature);
    }

    public function __invoke(Request $request, mixed $response, callable $next): mixed
    {
        return ($this->cookieParserFactory())($request, $response, $next);
    }
}
