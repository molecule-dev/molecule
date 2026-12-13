<?php

declare(strict_types=1);

namespace Molecule\Server;

use Molecule\Bonds;
use Molecule\Core\ErrorTracking;
use RuntimeException;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;
use Throwable;

final class FastifyResourceRouter
{
    /** @var array<string,array{statusCode:int,errorKey:string,message:string}> */
    public const CLIENT_ERROR_CODES = [
        'FST_ERR_CTP_INVALID_JSON_BODY' => [
            'statusCode' => 400,
            'errorKey' => 'middleware.error.badRequest',
            'message' => 'Bad request.',
        ],
        'FST_ERR_CTP_EMPTY_JSON_BODY' => [
            'statusCode' => 400,
            'errorKey' => 'middleware.error.badRequest',
            'message' => 'Bad request.',
        ],
        'FST_ERR_CTP_BODY_TOO_LARGE' => [
            'statusCode' => 413,
            'errorKey' => 'middleware.error.payloadTooLarge',
            'message' => 'The request is too large.',
        ],
        'FST_ERR_CTP_INVALID_MEDIA_TYPE' => [
            'statusCode' => 415,
            'errorKey' => 'middleware.error.badRequest',
            'message' => 'Unsupported media type.',
        ],
        'entity.parse.failed' => [
            'statusCode' => 400,
            'errorKey' => 'middleware.error.badRequest',
            'message' => 'Bad request.',
        ],
        'entity.too.large' => [
            'statusCode' => 413,
            'errorKey' => 'middleware.error.payloadTooLarge',
            'message' => 'The request is too large.',
        ],
    ];

    /** @var list<array{kind:string,prefix?:string,methods?:list<string>,path?:string,handlers?:list<callable>,child?:self}> */
    private array $operations = [];

    /** @param callable(Request):?string|null $clientAddress */
    public function __construct(private readonly mixed $clientAddress = null) {}

    public function use(callable ...$handlers): self
    {
        $this->operations[] = ['kind' => 'use', 'handlers' => array_values($handlers)];

        return $this;
    }

    /** @param string|list<string> $method */
    public function on(string|array $method, string $path, callable ...$handlers): self
    {
        $methods = array_map('strtoupper', is_array($method) ? $method : [$method]);
        $this->operations[] = [
            'kind' => 'route',
            'methods' => $methods,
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

    /** @return array{statusCode:int,errorKey:string,message:string}|null */
    public static function classifyTaggedError(mixed $error): ?array
    {
        if (is_array($error)) {
            $status = $error['statusCode'] ?? null;
            $key = $error['errorKey'] ?? null;
            if (is_int($status) && $status >= 400 && $status <= 599 && is_string($key) && $key !== '') {
                return [
                    'statusCode' => $status,
                    'errorKey' => $key,
                    'message' => isset($error['message']) && is_string($error['message']) ? $error['message'] : 'Error',
                ];
            }
            foreach (['code', 'type'] as $field) {
                $val = $error[$field] ?? null;
                if (is_string($val) && isset(self::CLIENT_ERROR_CODES[$val])) {
                    return self::CLIENT_ERROR_CODES[$val];
                }
            }

            return null;
        }
        if (is_object($error)) {
            $props = get_object_vars($error);
            $status = $props['statusCode'] ?? null;
            $key = $props['errorKey'] ?? null;
            if (is_int($status) && $status >= 400 && $status <= 599 && is_string($key) && $key !== '') {
                $message = $error instanceof Throwable
                    ? $error->getMessage()
                    : (isset($props['message']) && is_string($props['message']) ? $props['message'] : 'Error');

                return ['statusCode' => $status, 'errorKey' => $key, 'message' => $message];
            }
            foreach (['code', 'type'] as $field) {
                $val = $props[$field] ?? null;
                if (is_string($val) && isset(self::CLIENT_ERROR_CODES[$val])) {
                    return self::CLIENT_ERROR_CODES[$val];
                }
            }
        }

        return null;
    }

    public static function sendSanitizedError(mixed $error, Request $request, FastifyResourceResponse $response, ?Bonds $bonds = null): void
    {
        if ($response->sent) {
            return;
        }
        $response->removeHeader('authorization');
        $response->removeHeader('set-cookie');
        $response->removeHeader('content-length');
        $response->clearCookies();

        if (is_string($error) && preg_match('/^Unauthorized\.?$/D', $error) === 1) {
            $response->setHeader('content-type', 'text/html; charset=utf-8');
            $response->status(401)->send($error);

            return;
        }

        $tagged = self::classifyTaggedError($error);
        if ($tagged !== null) {
            if ($tagged['statusCode'] >= 500 && $bonds !== null) {
                $bonds->getLogger()->warn($tagged['message'], ['errorKey' => $tagged['errorKey']]);
            }
            $response->status($tagged['statusCode'])->json([
                'error' => $tagged['message'],
                'errorKey' => $tagged['errorKey'],
            ]);

            return;
        }

        if ($bonds !== null) {
            $bonds->getLogger()->error('An API request failed.');
            (new ErrorTracking($bonds))->captureException(new RuntimeException('An API request failed.'), [
                'tags' => ['source' => 'fastify'],
                'request' => ['method' => $request->getMethod(), 'url' => $request->getPathInfo()],
            ]);
        }
        $response->setHeader('content-type', 'application/json; charset=utf-8');
        $response->status(500)->send('{"error":"Internal Server Error"}');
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

    /** @param list<callable> $inherited */
    public function dispatch(Request $request, FastifyResourceResponse $response, ?Bonds $bonds = null, string $pathOverride = '', array $inherited = []): ?Response
    {
        if (! $request->attributes->has('query')) {
            $request->attributes->set('query', self::parseQuery($request));
        }
        if (! $request->attributes->has('params')) {
            $request->attributes->set('params', []);
        }
        if (is_callable($this->clientAddress) && ! $request->attributes->has('ip')) {
            $request->attributes->set('ip', ($this->clientAddress)($request));
        }

        $method = strtoupper($request->getMethod());
        $path = $pathOverride !== '' ? $pathOverride : self::normalizePath($request->getPathInfo());
        $active = $inherited;

        try {
            foreach ($this->operations as $op) {
                if ($op['kind'] === 'use') {
                    foreach ($op['handlers'] ?? [] as $mw) {
                        $active[] = $mw;
                    }

                    continue;
                }
                if ($op['kind'] === 'mount' && isset($op['child'])) {
                    $subPath = self::stripPrefix($path, $op['prefix'] ?? '/');
                    if ($subPath === null) {
                        continue;
                    }
                    $res = $op['child']->dispatch($request, $response, $bonds, $subPath, $active);
                    if ($res !== null) {
                        return $res;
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
                    $chain = [...$active, ...($op['handlers'] ?? [])];

                    return self::runHandlers($chain, $request, $response, $bonds);
                }
            }
        } catch (FastifyNextError $forwarded) {
            self::sendSanitizedError($forwarded->error, $request, $response, $bonds);

            return $response->toResponse($method === 'HEAD');
        } catch (Throwable $error) {
            self::sendSanitizedError($error, $request, $response, $bonds);

            return $response->toResponse($method === 'HEAD');
        }

        return null;
    }

    /** @param list<callable> $handlers */
    public static function runHandlers(array $handlers, Request $request, FastifyResourceResponse $response, ?Bonds $bonds = null): ?Response
    {
        $isHead = strtoupper($request->getMethod()) === 'HEAD';
        try {
            foreach ($handlers as $handler) {
                if ($response->sent) {
                    return $response->toResponse($isHead);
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
                    throw new FastifyNextError($forwardedError);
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
                if ($response->sent) {
                    return $response->toResponse($isHead);
                }
                if (! $continued) {
                    return $response->toResponse($isHead);
                }
            }
        } catch (FastifyNextError $forwarded) {
            self::sendSanitizedError($forwarded->error, $request, $response, $bonds);

            return $response->toResponse($isHead);
        } catch (Throwable $error) {
            self::sendSanitizedError($error, $request, $response, $bonds);

            return $response->toResponse($isHead);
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
