<?php

declare(strict_types=1);

namespace Molecule\Testing;

use RuntimeException;

/**
 * Deterministic fixture-backed mock HTTP server matching `@molecule/api-mock-server`.
 */
final class MockServer
{
    /** @var list<string> */
    private const array SUB_ENDPOINT_FILES = ['reports', 'storefront', 'admin'];

    /** @var list<string> */
    private const array CRUD_SUB_ENDPOINT_FILES = ['admin'];

    /** @var list<string> */
    private const array VALID_STATES = ['success', 'empty', 'error', 'unauthorized'];

    public readonly string $appType;

    public readonly string $host;

    public readonly int $port;

    /** @var array{appType:string,endpoints:array<string,array{endpoint:array{method:string,path:string,requiresAuth:bool,responseHints:array<string,mixed>},successResponse:mixed,emptyResponse:mixed,errorResponse:array{error:string}}>} */
    private readonly array $fixtures;

    /** @var list<array{key:string,method:string,path:string,pattern:string,paramNames:list<string>,fixture:array{endpoint:array{method:string,path:string},successResponse:mixed,emptyResponse:mixed,errorResponse:array{error:string}}}> */
    private readonly array $routes;

    /** @var array<string,array{state:string,delay?:int,statusCode?:int}> */
    private array $stateOverrides = [];

    /** @var array{state:string,delay?:int,statusCode?:int} */
    private array $currentDefaultState;

    private readonly int $defaultDelay;

    /**
     * @param  array{
     *   appType:string,
     *   fixturesPath?:string,
     *   port?:int,
     *   host?:string,
     *   defaultDelay?:int,
     *   defaultState?:string,
     *   endpointStates?:array<string,array{state:string,delay?:int,statusCode?:int}>,
     *   customFixtures?:array{appType:string,endpoints:array<string,array{endpoint:array{method:string,path:string,requiresAuth:bool,responseHints:array<string,mixed>},successResponse:mixed,emptyResponse:mixed,errorResponse:array{error:string}}>}
     * }  $config
     */
    public function __construct(array $config)
    {
        $this->appType = $config['appType'];
        $this->host = $config['host'] ?? '127.0.0.1';
        $this->port = $config['port'] ?? 4000;
        $this->defaultDelay = $config['defaultDelay'] ?? 0;
        $this->currentDefaultState = [
            'state' => $config['defaultState'] ?? 'success',
            'delay' => $this->defaultDelay,
        ];
        $this->stateOverrides = $config['endpointStates'] ?? [];
        $this->fixtures = self::buildMockFixtureSet($config);
        $this->routes = FixtureRouter::compileFixtureRoutes($this->fixtures['endpoints']);
    }

    /**
     * @param  array{state:string,delay?:int,statusCode?:int}  $state
     */
    public function setState(string $endpointKey, array $state): void
    {
        $this->stateOverrides[$endpointKey] = $state;
    }

    public function clearState(string $endpointKey): void
    {
        unset($this->stateOverrides[$endpointKey]);
    }

    public function setDefaultState(string $state): void
    {
        $this->currentDefaultState = ['state' => $state, 'delay' => $this->defaultDelay];
    }

    /**
     * @return array{appType:string,endpoints:array<string,array{endpoint:array{method:string,path:string,requiresAuth:bool,responseHints:array<string,mixed>},successResponse:mixed,emptyResponse:mixed,errorResponse:array{error:string}}>}
     */
    public function getFixtures(): array
    {
        return $this->fixtures;
    }

    /**
     * Dispatches an HTTP request through the mock server router, state controls, and CORS headers.
     *
     * @param  array<string,string>  $query
     * @param  array<string,string>  $headers
     * @return array{status:int,headers:array<string,string>,body:mixed}
     */
    public function handleRequest(string $method, string $path, array $query = [], array $headers = []): array
    {
        $upper = strtoupper($method);
        $respHeaders = [
            'access-control-allow-origin' => '*',
            'access-control-allow-methods' => 'GET, POST, PUT, DELETE, OPTIONS, PATCH',
            'access-control-allow-headers' => 'Content-Type, Authorization, X-Mock-State, X-Mock-Delay, X-Mock-Status',
            'access-control-max-age' => '86400',
        ];

        if ($upper === 'OPTIONS') {
            return ['status' => 204, 'headers' => $respHeaders, 'body' => null];
        }

        if ($upper === 'GET' && $path === '/health') {
            return [
                'status' => 200,
                'headers' => $respHeaders,
                'body' => [
                    'status' => 'ok',
                    'appType' => $this->appType,
                    'endpoints' => count($this->fixtures['endpoints']),
                ],
            ];
        }

        $lowerHeaders = array_change_key_case($headers, CASE_LOWER);
        $stateParam = $query['_state'] ?? $lowerHeaders['x-mock-state'] ?? null;
        $delayParam = $query['_delay'] ?? $lowerHeaders['x-mock-delay'] ?? null;
        $statusParam = $query['_status'] ?? $lowerHeaders['x-mock-status'] ?? null;

        $requestState = $this->currentDefaultState;
        if (is_string($stateParam) && $stateParam !== '') {
            $norm = strtolower(trim($stateParam));
            if (in_array($norm, self::VALID_STATES, true)) {
                $requestState['state'] = $norm;
            } else {
                $respHeaders['x-mock-invalid-state'] = $stateParam;
            }
        }
        if (is_string($delayParam) && is_numeric($delayParam) && (float) $delayParam >= 0) {
            $requestState['delay'] = min((int) $delayParam, MockStates::MAX_MOCK_DELAY_MS);
        }
        if (is_string($statusParam) && is_numeric($statusParam)) {
            $st = (int) $statusParam;
            if ($st >= 100 && $st < 600) {
                $requestState['statusCode'] = $st;
            }
        }

        $match = FixtureRouter::matchFixtureRoute($this->routes, $upper, $path);
        if ($match === null) {
            $respHeaders['x-mock-unmatched'] = 'true';
            $unmatched = FixtureRouter::unmatchedFixtureResponse($upper, $requestState);

            return ['status' => $unmatched['status'], 'headers' => $respHeaders, 'body' => $unmatched['body']];
        }

        $key = $match['route']['key'];
        $apiKey = str_replace(' /api/api/', ' /api/', preg_replace('/ \//', ' /api/', $key, 1) ?? $key);
        $bareKey = preg_replace('/ \/api\//', ' /', $key, 1) ?? $key;
        $override = $this->stateOverrides[$key] ?? $this->stateOverrides[$apiKey] ?? $this->stateOverrides[$bareKey] ?? null;
        $effectiveState = $override !== null ? array_merge($requestState, $override) : $requestState;

        $resp = FixtureRouter::fixtureResponse($match['route']['fixture'], $match['route']['method'], $effectiveState);

        return ['status' => $resp['status'], 'headers' => $respHeaders, 'body' => $resp['body']];
    }

    /**
     * @return array{appType:string,resources:array<string,list<array<string,mixed>>>,reports?:array<string,mixed>}|null
     */
    public static function loadFixturesFromDirectory(string $fixturesDir, string $appType): ?array
    {
        if (! is_dir($fixturesDir)) {
            return null;
        }
        $entries = scandir($fixturesDir) ?: [];
        $files = array_values(array_filter($entries, static fn (string $f): bool => str_ends_with($f, '.json')));
        if ($files === []) {
            return null;
        }
        sort($files);

        $resources = [];
        $reports = [];
        foreach ($files as $file) {
            $name = basename($file, '.json');
            $fullPath = rtrim($fixturesDir, '/').'/'.$file;
            $raw = (string) file_get_contents($fullPath);
            $data = json_decode($raw, true);
            if (json_last_error() !== JSON_ERROR_NONE) {
                throw new RuntimeException("Invalid JSON in fixture file {$fullPath}: ".json_last_error_msg());
            }
            if (is_array($data) && array_is_list($data)) {
                /** @var list<array<string,mixed>> $list */
                $list = $data;
                $resources[$name] = $list;
            } elseif (is_array($data)) {
                if (in_array($name, self::SUB_ENDPOINT_FILES, true)) {
                    foreach ($data as $k => $v) {
                        $fullKey = ltrim(($name === 'reports' ? '' : $name.'/').$k, '/');
                        if (is_array($v) && array_is_list($v) && in_array($name, self::CRUD_SUB_ENDPOINT_FILES, true)) {
                            /** @var list<array<string,mixed>> $vList */
                            $vList = $v;
                            $resources[$fullKey] = $vList;
                        } else {
                            $reports[$fullKey] = $v;
                        }
                    }
                } else {
                    /** @var array<string,mixed> $record */
                    $record = $data;
                    $resources[$name] = [$record];
                }
            }
        }

        $pool = ['appType' => $appType, 'resources' => $resources];
        if ($reports !== []) {
            $pool['reports'] = $reports;
        }

        return $pool;
    }

    /**
     * @return array{appType:string,endpoints:array<string,array{endpoint:array{method:string,path:string,requiresAuth:bool,responseHints:array<string,mixed>},successResponse:mixed,emptyResponse:mixed,errorResponse:array{error:string}}>}|null
     */
    public static function generateFixtures(string $fixturesDir, ?string $appType = null): ?array
    {
        $resolvedAppType = $appType ?? basename($fixturesDir);
        $pool = self::loadFixturesFromDirectory($fixturesDir, $resolvedAppType);
        if ($pool === null) {
            return null;
        }

        $endpoints = [];
        foreach ($pool['resources'] as $resourceName => $records) {
            $basePath = "/api/{$resourceName}";
            if ($resourceName === 'cart') {
                $subtotal = 0;
                foreach ($records as $r) {
                    $qty = is_int($r['quantity'] ?? null) || is_float($r['quantity'] ?? null) ? $r['quantity'] : 1;
                    $product = is_array($r['product'] ?? null) ? $r['product'] : null;
                    $price = $product !== null && (is_int($product['price'] ?? null) || is_float($product['price'] ?? null)) ? $product['price'] : 0;
                    $subtotal += $qty * $price;
                }
                $shipping = $subtotal > 0 ? 500 : 0;
                $tax = (int) round($subtotal * 0.08);
                $total = $subtotal + $shipping + $tax;
                $cartEnvelope = ['items' => $records, 'subtotal' => $subtotal, 'shipping' => $shipping, 'tax' => $tax, 'total' => $total];
                $emptyCart = ['items' => [], 'subtotal' => 0, 'shipping' => 0, 'tax' => 0, 'total' => 0];
                $hints = ['isList' => false, 'isPaginated' => false, 'hasNestedResources' => false, 'resourceName' => $resourceName];

                $endpoints["GET {$basePath}"] = [
                    'endpoint' => ['method' => 'GET', 'path' => $basePath, 'requiresAuth' => true, 'responseHints' => $hints],
                    'successResponse' => $cartEnvelope,
                    'emptyResponse' => $emptyCart,
                    'errorResponse' => ['error' => 'Internal server error'],
                ];
                $endpoints["POST {$basePath}"] = [
                    'endpoint' => ['method' => 'POST', 'path' => $basePath, 'requiresAuth' => true, 'responseHints' => $hints],
                    'successResponse' => $cartEnvelope,
                    'emptyResponse' => $cartEnvelope,
                    'errorResponse' => ['error' => 'Internal server error'],
                ];
                $endpoints["POST {$basePath}/promo"] = [
                    'endpoint' => ['method' => 'POST', 'path' => "{$basePath}/promo", 'requiresAuth' => true, 'responseHints' => $hints],
                    'successResponse' => array_merge($cartEnvelope, ['promoApplied' => true, 'discount' => (int) round($subtotal * 0.1)]),
                    'emptyResponse' => $cartEnvelope,
                    'errorResponse' => ['error' => 'Invalid promo code'],
                ];
                $endpoints["DELETE {$basePath}/:id"] = [
                    'endpoint' => ['method' => 'DELETE', 'path' => "{$basePath}/:id", 'requiresAuth' => true, 'responseHints' => $hints],
                    'successResponse' => $emptyCart,
                    'emptyResponse' => $emptyCart,
                    'errorResponse' => ['error' => 'Internal server error'],
                ];

                continue;
            }

            $listHints = ['isList' => true, 'isPaginated' => false, 'hasNestedResources' => false, 'resourceName' => $resourceName];
            $itemHints = ['isList' => false, 'isPaginated' => false, 'hasNestedResources' => false, 'resourceName' => $resourceName];
            $first = $records[0] ?? [];

            $endpoints["GET {$basePath}"] = [
                'endpoint' => ['method' => 'GET', 'path' => $basePath, 'requiresAuth' => true, 'responseHints' => $listHints],
                'successResponse' => $records,
                'emptyResponse' => [],
                'errorResponse' => ['error' => 'Internal server error'],
            ];
            $endpoints["GET {$basePath}/:id"] = [
                'endpoint' => ['method' => 'GET', 'path' => "{$basePath}/:id", 'requiresAuth' => true, 'responseHints' => $itemHints],
                'successResponse' => $first,
                'emptyResponse' => null,
                'errorResponse' => ['error' => 'Internal server error'],
            ];
            $endpoints["POST {$basePath}"] = [
                'endpoint' => ['method' => 'POST', 'path' => $basePath, 'requiresAuth' => true, 'responseHints' => $itemHints],
                'successResponse' => $first,
                'emptyResponse' => $first,
                'errorResponse' => ['error' => 'Internal server error'],
            ];
            $endpoints["PUT {$basePath}/:id"] = [
                'endpoint' => ['method' => 'PUT', 'path' => "{$basePath}/:id", 'requiresAuth' => true, 'responseHints' => $itemHints],
                'successResponse' => $first,
                'emptyResponse' => $first,
                'errorResponse' => ['error' => 'Internal server error'],
            ];
            $endpoints["PATCH {$basePath}/:id"] = [
                'endpoint' => ['method' => 'PATCH', 'path' => "{$basePath}/:id", 'requiresAuth' => true, 'responseHints' => $itemHints],
                'successResponse' => $first,
                'emptyResponse' => $first,
                'errorResponse' => ['error' => 'Internal server error'],
            ];
            $endpoints["DELETE {$basePath}/:id"] = [
                'endpoint' => ['method' => 'DELETE', 'path' => "{$basePath}/:id", 'requiresAuth' => true, 'responseHints' => $itemHints],
                'successResponse' => null,
                'emptyResponse' => null,
                'errorResponse' => ['error' => 'Internal server error'],
            ];
        }

        foreach ($pool['reports'] ?? [] as $reportKey => $reportData) {
            $reportPath = str_contains($reportKey, '/') ? "/api/{$reportKey}" : "/api/reports/{$reportKey}";
            $endpoints["GET {$reportPath}"] = [
                'endpoint' => [
                    'method' => 'GET',
                    'path' => $reportPath,
                    'requiresAuth' => true,
                    'responseHints' => ['isList' => false, 'isPaginated' => false, 'hasNestedResources' => false, 'resourceName' => 'reports'],
                ],
                'successResponse' => $reportData,
                'emptyResponse' => is_array($reportData) && array_is_list($reportData) ? [] : (object) [],
                'errorResponse' => ['error' => 'Internal server error'],
            ];
        }

        return ['appType' => $resolvedAppType, 'endpoints' => $endpoints];
    }

    /**
     * @param  array{
     *   appType:string,
     *   fixturesPath?:string,
     *   customFixtures?:array{appType:string,endpoints:array<string,array{endpoint:array{method:string,path:string,requiresAuth:bool,responseHints:array<string,mixed>},successResponse:mixed,emptyResponse:mixed,errorResponse:array{error:string}}>}
     * }  $config
     * @return array{appType:string,endpoints:array<string,array{endpoint:array{method:string,path:string,requiresAuth:bool,responseHints:array<string,mixed>},successResponse:mixed,emptyResponse:mixed,errorResponse:array{error:string}}>}
     */
    public static function buildMockFixtureSet(array $config): array
    {
        if (isset($config['customFixtures'])) {
            return $config['customFixtures'];
        }
        $fixturesPath = $config['fixturesPath'] ?? null;
        if ($fixturesPath === null || $fixturesPath === '') {
            throw new RuntimeException(
                "No fixture data available for app type: {$config['appType']}. Pass fixturesPath ".
                "(a directory of *.json fixture files, e.g. './api/fixtures'). ".
                "Resolving by appType alone looks up mlcl/templates/apps/{$config['appType']}/api/fixtures/ ".
                'and only works inside the molecule workspace — in a scaffolded project, fixturesPath is required.',
            );
        }
        $generated = self::generateFixtures($fixturesPath, $config['appType']);
        if ($generated === null) {
            throw new RuntimeException(
                "No fixture data available at path: {$fixturesPath} — ".
                'the directory is missing or contains no *.json fixture files.',
            );
        }

        return $generated;
    }
}
