<?php

declare(strict_types=1);

namespace Molecule\Testing;

/**
 * Fixture route compiler and matcher matching `@molecule/api-mock-server/router`.
 */
final class FixtureRouter
{
    public static function toApiPath(string $path): string
    {
        return str_starts_with($path, '/api') ? $path : '/api'.$path;
    }

    public static function paramCount(string $path): int
    {
        $count = 0;
        foreach (explode('/', $path) as $seg) {
            if (str_starts_with($seg, ':')) {
                $count++;
            }
        }

        return $count;
    }

    /**
     * @return array{pattern:string,paramNames:list<string>}
     */
    public static function compileRoutePath(string $path): array
    {
        $paramNames = [];
        $source = '';
        $len = strlen($path);
        for ($i = 0; $i < $len; $i++) {
            $ch = $path[$i];
            if ($ch === ':' || $ch === '*') {
                if (preg_match('/^[A-Za-z_$][\w$]*/', substr($path, $i + 1), $m)) {
                    $name = $m[0];
                    $paramNames[] = $name;
                    $source .= $ch === ':' ? '([^\/]+?)' : '(.+?)';
                    $i += strlen($name);

                    continue;
                }
            }
            if ($ch === '{') {
                $source .= '(?:';

                continue;
            }
            if ($ch === '}') {
                $source .= ')?';

                continue;
            }
            $source .= preg_replace('/([.+?^$|()\[\]\\\\\/])/', '\\\\$1', $ch);
        }
        $trimmed = str_ends_with($source, '\\/') && strlen($source) > 2 ? substr($source, 0, -2) : $source;

        return [
            'pattern' => '/^'.$trimmed.'\/?$/i',
            'paramNames' => $paramNames,
        ];
    }

    /**
     * @param  array<string,array{endpoint:array{method:string,path:string},successResponse:mixed,emptyResponse:mixed,errorResponse:array{error:string}}>  $endpoints
     * @return list<array{key:string,method:string,path:string,pattern:string,paramNames:list<string>,fixture:array{endpoint:array{method:string,path:string},successResponse:mixed,emptyResponse:mixed,errorResponse:array{error:string}}}>
     */
    public static function compileFixtureRoutes(array $endpoints): array
    {
        $routes = [];
        $idx = 0;
        foreach ($endpoints as $key => $fixture) {
            $path = self::toApiPath($fixture['endpoint']['path']);
            $compiled = self::compileRoutePath($path);
            $routes[] = [
                'order' => $idx++,
                'paramsCount' => self::paramCount($path),
                'route' => [
                    'key' => (string) $key,
                    'method' => strtoupper($fixture['endpoint']['method']),
                    'path' => $path,
                    'pattern' => $compiled['pattern'],
                    'paramNames' => $compiled['paramNames'],
                    'fixture' => $fixture,
                ],
            ];
        }
        usort($routes, static fn (array $a, array $b): int => ($a['paramsCount'] <=> $b['paramsCount']) ?: ($a['order'] <=> $b['order']));

        return array_map(static fn (array $r): array => $r['route'], $routes);
    }

    /**
     * @param  list<array{key:string,method:string,path:string,pattern:string,paramNames:list<string>,fixture:array{endpoint:array{method:string,path:string},successResponse:mixed,emptyResponse:mixed,errorResponse:array{error:string}}}>  $routes
     * @return array{route:array{key:string,method:string,path:string,pattern:string,paramNames:list<string>,fixture:array{endpoint:array{method:string,path:string},successResponse:mixed,emptyResponse:mixed,errorResponse:array{error:string}}},params:array<string,string>}|null
     */
    public static function matchFixtureRoute(array $routes, string $method, string $pathname): ?array
    {
        $upper = strtoupper($method);
        foreach ($routes as $route) {
            if ($route['method'] !== $upper) {
                continue;
            }
            if (! preg_match($route['pattern'], $pathname, $m)) {
                continue;
            }
            $params = [];
            foreach ($route['paramNames'] as $i => $name) {
                if (! isset($m[$i + 1])) {
                    continue;
                }
                $raw = $m[$i + 1];
                $params[$name] = rawurldecode($raw);
            }

            return ['route' => $route, 'params' => $params];
        }

        return null;
    }

    /**
     * @param  array{successResponse:mixed,emptyResponse:mixed,errorResponse:array{error:string}}  $fixture
     * @param  array{state:string,delay?:int,statusCode?:int}  $state
     * @return array{status:int,body:mixed}
     */
    public static function fixtureResponse(array $fixture, string $method, array $state): array
    {
        $status = MockStates::getStatusCode($state, $method);
        $body = MockStates::getResponseBody($state, $method, $fixture);

        return ['status' => $status, 'body' => $status === 204 ? null : $body];
    }

    /**
     * @param  array{state:string,delay?:int,statusCode?:int}|null  $state
     * @return array{status:int,body:mixed}
     */
    public static function unmatchedFixtureResponse(string $method, ?array $state = null): array
    {
        if (($state['state'] ?? null) === 'error') {
            return ['status' => 500, 'body' => ['error' => 'Internal server error']];
        }
        if (($state['state'] ?? null) === 'unauthorized') {
            return ['status' => 401, 'body' => ['error' => 'Unauthorized']];
        }
        $upper = strtoupper($method);
        if ($upper === 'GET') {
            return ['status' => 200, 'body' => []];
        }
        if ($upper === 'DELETE') {
            return ['status' => 204, 'body' => null];
        }

        return ['status' => 200, 'body' => (object) []];
    }

    /**
     * @param  array{appType:string,endpoints:array<string,array{endpoint:array{method:string,path:string},successResponse:mixed,emptyResponse:mixed,errorResponse:array{error:string}}>}  $set
     * @return array{appType:string,endpoints:list<array{0:string,1:array{endpoint:array{method:string,path:string},successResponse:mixed,emptyResponse:mixed,errorResponse:array{error:string}}}>}
     */
    public static function serializeFixtureSet(array $set): array
    {
        $list = [];
        foreach ($set['endpoints'] as $key => $fixture) {
            $list[] = [
                (string) $key,
                [
                    'endpoint' => [
                        'method' => $fixture['endpoint']['method'],
                        'path' => $fixture['endpoint']['path'],
                    ],
                    'successResponse' => $fixture['successResponse'],
                    'emptyResponse' => $fixture['emptyResponse'],
                    'errorResponse' => $fixture['errorResponse'],
                ],
            ];
        }

        return ['appType' => $set['appType'], 'endpoints' => $list];
    }
}
