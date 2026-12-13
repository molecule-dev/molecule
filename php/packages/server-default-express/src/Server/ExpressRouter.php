<?php

declare(strict_types=1);

namespace Molecule\Server;

use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;
use Throwable;

final class ExpressRouter
{
    /** @var list<array{kind:string,prefix?:string,methods?:list<string>,path?:string,handlers?:list<callable>,child?:self}> */
    private array $operations = [];

    public function use(string|callable $pathOrHandler, callable|self ...$handlers): self
    {
        if (is_string($pathOrHandler)) {
            $prefix = self::normalizePath($pathOrHandler);
            foreach ($handlers as $item) {
                if ($item instanceof self) {
                    $this->operations[] = ['kind' => 'mount', 'prefix' => $prefix, 'child' => $item];
                } else {
                    $this->operations[] = ['kind' => 'use', 'prefix' => $prefix, 'handlers' => [$item]];
                }
            }

            return $this;
        }
        $list = [$pathOrHandler];
        foreach ($handlers as $item) {
            if (is_callable($item)) {
                $list[] = $item;
            }
        }
        $this->operations[] = ['kind' => 'use', 'prefix' => '/', 'handlers' => $list];

        return $this;
    }

    /** @param string|list<string> $methods */
    public function on(string|array $methods, string $path, callable ...$handlers): self
    {
        $verbs = array_map('strtoupper', is_array($methods) ? $methods : [$methods]);
        $this->operations[] = [
            'kind' => 'route',
            'methods' => $verbs,
            'path' => self::normalizePath($path),
            'handlers' => array_values($handlers),
        ];

        return $this;
    }

    public function get(string $path, callable ...$handlers): self
    {
        return $this->on('GET', $path, ...$handlers);
    }

    public function post(string $path, callable ...$handlers): self
    {
        return $this->on('POST', $path, ...$handlers);
    }

    public function put(string $path, callable ...$handlers): self
    {
        return $this->on('PUT', $path, ...$handlers);
    }

    public function patch(string $path, callable ...$handlers): self
    {
        return $this->on('PATCH', $path, ...$handlers);
    }

    public function delete(string $path, callable ...$handlers): self
    {
        return $this->on('DELETE', $path, ...$handlers);
    }

    public function head(string $path, callable ...$handlers): self
    {
        return $this->on('HEAD', $path, ...$handlers);
    }

    public function options(string $path, callable ...$handlers): self
    {
        return $this->on('OPTIONS', $path, ...$handlers);
    }

    public function route(string $prefix, self $child): self
    {
        $this->operations[] = ['kind' => 'mount', 'prefix' => self::normalizePath($prefix), 'child' => $child];

        return $this;
    }

    /** @return array<string,string|list<string>> */
    public static function parseQuery(Request $request): array
    {
        $raw = (string) ($request->server->get('QUERY_STRING') ?? '');
        if ($raw === '') {
            return [];
        }
        $values = [];
        foreach (explode('&', $raw) as $pair) {
            if ($pair === '') {
                continue;
            }
            [$name, $value] = array_pad(explode('=', $pair, 2), 2, '');
            $name = urldecode($name);
            $value = urldecode($value);
            if (! array_key_exists($name, $values)) {
                $values[$name] = $value;
            } elseif (is_array($values[$name])) {
                $values[$name][] = $value;
            } else {
                $values[$name] = [$values[$name], $value];
            }
        }

        return $values;
    }

    /**
     * Dispatches a request through this router's middleware and routes.
     * Returns null if no route matched and no middleware terminated the response.
     *
     * @param  callable(mixed, Request, ExpressResponse): Response  $errorHandler
     */
    public function dispatch(Request $request, ExpressResponse $response, callable $errorHandler, string $pathOverride = ''): ?Response
    {
        if (! $request->attributes->has('query')) {
            $request->attributes->set('query', self::parseQuery($request));
        }
        if (! $request->attributes->has('params')) {
            $request->attributes->set('params', []);
        }
        $method = strtoupper($request->getMethod());
        $path = $pathOverride !== '' ? $pathOverride : self::normalizePath($request->getPathInfo());

        try {
            foreach ($this->operations as $op) {
                if ($op['kind'] === 'use') {
                    $prefix = $op['prefix'] ?? '/';
                    if (! self::matchesPrefix($path, $prefix)) {
                        continue;
                    }
                    $result = self::runHandlers($op['handlers'] ?? [], $request, $response);
                    if ($result !== null) {
                        return $result;
                    }

                    continue;
                }
                if ($op['kind'] === 'mount' && isset($op['child'])) {
                    $prefix = $op['prefix'] ?? '/';
                    $subPath = self::stripPrefix($path, $prefix);
                    if ($subPath === null) {
                        continue;
                    }
                    $result = $op['child']->dispatch($request, $response, $errorHandler, $subPath);
                    if ($result !== null) {
                        return $result;
                    }

                    continue;
                }
                if ($op['kind'] === 'route') {
                    $methods = $op['methods'] ?? [];
                    $verbMatches = in_array($method, $methods, true) || ($method === 'HEAD' && in_array('GET', $methods, true));
                    if (! $verbMatches) {
                        continue;
                    }
                    $params = self::matchRoute($op['path'] ?? '/', $path);
                    if ($params === null) {
                        continue;
                    }
                    /** @var array<string,string> $existing */
                    $existing = is_array($request->attributes->get('params')) ? $request->attributes->get('params') : [];
                    $request->attributes->set('params', array_merge($existing, $params));
                    $result = self::runHandlers($op['handlers'] ?? [], $request, $response);
                    if ($result !== null) {
                        return $result;
                    }
                }
            }
        } catch (ExpressNextError $forwarded) {
            return $errorHandler($forwarded->error, $request, $response);
        } catch (Throwable $error) {
            return $errorHandler($error, $request, $response);
        }

        return null;
    }

    /**
     * @param  list<callable>  $handlers
     */
    public static function runHandlers(array $handlers, Request $request, ExpressResponse $response): ?Response
    {
        $isHead = strtoupper($request->getMethod()) === 'HEAD';
        foreach ($handlers as $handler) {
            if ($response->headersSent) {
                return $response->toSymfonyResponse($isHead);
            }
            $continued = false;
            $forwardedError = null;
            $next = static function (mixed $error = null) use (&$continued, &$forwardedError): null {
                $continued = true;
                if ($error !== null) {
                    $forwardedError = $error;
                }

                return null;
            };
            $ret = $handler($request, $response, $next);
            if ($forwardedError !== null) {
                throw new ExpressNextError($forwardedError);
            }
            if ($ret instanceof Response) {
                $response->mergeFromSymfonyResponse($ret);
                if (! $continued) {
                    foreach ($response->allHeaders() as $k => $v) {
                        if (! $ret->headers->has($k)) {
                            $ret->headers->set($k, $v);
                        }
                    }
                    $response->emitFinish();

                    return $ret;
                }
            }
            if ($response->headersSent) {
                return $response->toSymfonyResponse($isHead);
            }
            if (! $continued) {
                return $response->toSymfonyResponse($isHead);
            }
        }

        return null;
    }

    public static function normalizePath(string $path): string
    {
        $trimmed = trim($path);
        if ($trimmed === '' || $trimmed === '/') {
            return '/';
        }
        $withSlash = str_starts_with($trimmed, '/') ? $trimmed : '/'.$trimmed;

        return strlen($withSlash) > 1 ? rtrim($withSlash, '/') : $withSlash;
    }

    private static function matchesPrefix(string $path, string $prefix): bool
    {
        if ($prefix === '/') {
            return true;
        }

        return $path === $prefix || str_starts_with($path, $prefix.'/');
    }

    private static function stripPrefix(string $path, string $prefix): ?string
    {
        if ($prefix === '/') {
            return $path;
        }
        if ($path === $prefix) {
            return '/';
        }
        if (str_starts_with($path, $prefix.'/')) {
            return substr($path, strlen($prefix));
        }

        return null;
    }

    /** @return array<string,string>|null */
    private static function matchRoute(string $pattern, string $path): ?array
    {
        $normalizedPattern = self::normalizePath($pattern);
        $normalizedPath = self::normalizePath($path);
        if ($normalizedPattern === $normalizedPath) {
            return [];
        }
        $patternSegs = explode('/', ltrim($normalizedPattern, '/'));
        $pathSegs = explode('/', ltrim($normalizedPath, '/'));
        if (count($patternSegs) !== count($pathSegs)) {
            return null;
        }
        $params = [];
        foreach ($patternSegs as $i => $seg) {
            if (str_starts_with($seg, ':')) {
                $params[substr($seg, 1)] = rawurldecode($pathSegs[$i]);
            } elseif (str_starts_with($seg, '{') && str_ends_with($seg, '}')) {
                $params[substr($seg, 1, -1)] = rawurldecode($pathSegs[$i]);
            } elseif ($seg !== $pathSegs[$i]) {
                return null;
            }
        }

        return $params;
    }
}
