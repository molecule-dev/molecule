<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Closure;
use stdClass;
use TypeError;

/**
 * Pure OpenAPI 3.1 document builder, route-to-operation converter, runtime request validator,
 * and framework-agnostic JSON handler factory.
 *
 * @phpstan-type ValidationIssue array{in:'params'|'query'|'headers'|'body',path:string,message:string,code?:string}
 * @phpstan-type OperationSource array{params?:mixed,query?:mixed,headers?:mixed,body?:mixed,root?:mixed}
 */
final class OpenApi
{
    /** @var array<string,OperationSource> */
    private static array $operationSources = [];

    public function __construct() {}

    public static function isZodSchema(mixed $value): bool
    {
        if (is_object($value)) {
            $hasDef = property_exists($value, '_def') && (is_array($value->_def) || is_object($value->_def));

            return $hasDef && method_exists($value, 'safeParse') && method_exists($value, 'parse');
        }
        if (is_array($value) && ! array_is_list($value)) {
            return isset($value['_def']) && is_array($value['_def'])
                && isset($value['safeParse']) && is_callable($value['safeParse'])
                && isset($value['parse']) && is_callable($value['parse']);
        }

        return false;
    }

    public static function isJsonSchema(mixed $value): bool
    {
        if (! is_array($value) || ($value !== [] && array_is_list($value))) {
            return false;
        }

        return (isset($value['type']) && is_string($value['type']))
            || (isset($value['$ref']) && is_string($value['$ref']))
            || (isset($value['allOf']) && is_array($value['allOf']))
            || (isset($value['oneOf']) && is_array($value['oneOf']))
            || (isset($value['anyOf']) && is_array($value['anyOf']))
            || (isset($value['properties']) && is_array($value['properties']))
            || (isset($value['items']) && is_array($value['items']))
            || (isset($value['enum']) && is_array($value['enum']))
            || array_key_exists('const', $value);
    }

    public static function resolveRef(mixed $root, string $ref): mixed
    {
        if (! str_starts_with($ref, '#/')) {
            return null;
        }
        $segments = array_map(
            static fn (string $seg): string => str_replace(['~1', '~0'], ['/', '~'], $seg),
            explode('/', substr($ref, 2)),
        );
        $current = $root;
        foreach ($segments as $seg) {
            if (is_array($current) && array_key_exists($seg, $current)) {
                $current = $current[$seg];
            } else {
                return null;
            }
        }

        return $current;
    }

    public static function normalizePath(string $path): string
    {
        return preg_replace('/:([A-Za-z0-9_]+)/', '{$1}', $path) ?? $path;
    }

    /** @return array<string,mixed> */
    public static function zodToJsonSchema(mixed $schema): array
    {
        if (is_object($schema) && method_exists($schema, 'toJsonSchema')) {
            /** @var array<string,mixed> $converted */
            $converted = $schema->toJsonSchema();

            return self::stripSchemaTag($converted);
        }
        if (is_array($schema) && isset($schema['toJsonSchema']) && is_callable($schema['toJsonSchema'])) {
            /** @var array<string,mixed> $converted */
            $converted = ($schema['toJsonSchema'])();

            return self::stripSchemaTag($converted);
        }
        if (self::isZodSchema($schema)) {
            throw new TypeError('zodToJsonSchema: pass a Zod 4 schema or a JSON Schema fragment');
        }
        if (self::isJsonSchema($schema)) {
            /** @var array<string,mixed> $schema */
            return $schema;
        }

        throw new TypeError('zodToJsonSchema: input is neither a zod schema nor a JSON Schema fragment');
    }

    /**
     * @param  array<string,mixed>  $spec
     * @return array<string,mixed>
     */
    public static function defineOpenApi(array $spec): array
    {
        $info = $spec['info'] ?? null;
        if (
            ! is_array($info)
            || ! isset($info['title']) || ! is_string($info['title']) || $info['title'] === ''
            || ! isset($info['version']) || ! is_string($info['version']) || $info['version'] === ''
        ) {
            throw new TypeError('defineOpenApi: info.title and info.version are required');
        }

        $components = array_merge([
            'schemas' => [],
            'parameters' => [],
            'responses' => [],
            'requestBodies' => [],
            'securitySchemes' => [],
        ], is_array($spec['components'] ?? null) ? $spec['components'] : []);

        $paths = [];
        if (is_array($spec['paths'] ?? null)) {
            foreach ($spec['paths'] as $path => $item) {
                $paths[self::normalizePath((string) $path)] = $item;
            }
        }

        $doc = [
            'openapi' => '3.1.0',
            'info' => $info,
        ];
        if (isset($spec['servers'])) {
            $doc['servers'] = $spec['servers'];
        }
        $doc['paths'] = $paths;
        $doc['components'] = $components;
        if (isset($spec['security'])) {
            $doc['security'] = $spec['security'];
        }
        if (isset($spec['tags'])) {
            $doc['tags'] = $spec['tags'];
        }

        return $doc;
    }

    /**
     * @param  array<string,mixed>  $doc
     * @param  array{method:string,path:string}  $route
     * @param  array<string,mixed>  $operation
     * @return array<string,mixed>
     */
    public static function addRouteToDoc(array &$doc, array $route, array $operation): array
    {
        $path = self::normalizePath($route['path']);
        $paths = is_array($doc['paths'] ?? null) ? $doc['paths'] : [];
        $existing = is_array($paths[$path] ?? null) ? $paths[$path] : [];
        $existing[$route['method']] = $operation;
        $paths[$path] = $existing;
        $doc['paths'] = $paths;

        return $doc;
    }

    /**
     * @param  array<string,mixed>  $route
     * @return array<string,mixed>
     */
    public static function routeToOperation(array $route): array
    {
        $operation = [
            'responses' => self::buildResponses($route['response'] ?? null),
        ];

        if (isset($route['summary']) && is_string($route['summary']) && $route['summary'] !== '') {
            $operation['summary'] = $route['summary'];
        }
        if (isset($route['description']) && is_string($route['description']) && $route['description'] !== '') {
            $operation['description'] = $route['description'];
        }
        if (isset($route['operationId']) && is_string($route['operationId']) && $route['operationId'] !== '') {
            $operation['operationId'] = $route['operationId'];
        }
        if (isset($route['tags']) && is_array($route['tags']) && $route['tags'] !== []) {
            $operation['tags'] = array_values($route['tags']);
        }
        if (($route['deprecated'] ?? false) === true) {
            $operation['deprecated'] = true;
        }
        if (isset($route['security']) && is_array($route['security'])) {
            $operation['security'] = $route['security'];
        }

        $request = is_array($route['request'] ?? null) ? $route['request'] : [];
        $parameters = [];
        if (isset($request['params'])) {
            array_push($parameters, ...self::schemaToParameters($request['params'], 'path', true));
        }
        if (isset($request['query'])) {
            array_push($parameters, ...self::schemaToParameters($request['query'], 'query', false));
        }
        if (isset($request['headers'])) {
            array_push($parameters, ...self::schemaToParameters($request['headers'], 'header', false));
        }
        if ($parameters !== []) {
            $operation['parameters'] = $parameters;
        }

        if (isset($request['body'])) {
            $contentType = is_string($request['bodyContentType'] ?? null) ? $request['bodyContentType'] : 'application/json';
            $bodyDescription = is_string($request['bodyDescription'] ?? null) ? $request['bodyDescription'] : null;
            $operation['requestBody'] = self::buildRequestBody($request['body'], $contentType, $bodyDescription);
        }

        return $operation;
    }

    /**
     * @param  array<string,mixed>  $operation
     * @param  OperationSource  $source
     * @return array<string,mixed>
     */
    public static function attachOperationSource(array $operation, array $source): array
    {
        self::$operationSources[self::operationKey($operation)] = $source;

        return $operation;
    }

    /**
     * @param  array<string,mixed>  $operation
     * @return OperationSource|null
     */
    public static function getOperationSource(array $operation): ?array
    {
        return self::$operationSources[self::operationKey($operation)] ?? null;
    }

    public static function clearOperationSources(): void
    {
        self::$operationSources = [];
    }

    /**
     * @param  array<string,mixed>  $route
     * @param  array<string,mixed>  $operation
     * @return array<string,mixed>
     */
    public static function annotateOperation(array $route, array $operation, mixed $root = null): array
    {
        $request = is_array($route['request'] ?? null) ? $route['request'] : [];
        $source = [];
        if (array_key_exists('params', $request)) {
            $source['params'] = $request['params'];
        }
        if (array_key_exists('query', $request)) {
            $source['query'] = $request['query'];
        }
        if (array_key_exists('headers', $request)) {
            $source['headers'] = $request['headers'];
        }
        if (array_key_exists('body', $request)) {
            $source['body'] = $request['body'];
        }
        if ($root !== null) {
            $source['root'] = $root;
        }

        return self::attachOperationSource($operation, $source);
    }

    /**
     * @param  array<string,mixed>  $operation
     * @param  array{params?:array<string,mixed>,query?:array<string,mixed>,headers?:array<string,mixed>,body?:mixed}  $payload
     * @param  OperationSource|null  $sourceOverride
     * @return array{success:true,data:array<string,mixed>}|array{success:false,errors:list<ValidationIssue>}
     */
    public static function validateRequest(array $operation, array $payload, ?array $sourceOverride = null): array
    {
        $source = $sourceOverride ?? self::getOperationSource($operation);
        $root = $source['root'] ?? null;
        /** @var list<ValidationIssue> $issues */
        $issues = [];
        /** @var array<string,mixed> $data */
        $data = [];

        $parameters = is_array($operation['parameters'] ?? null) ? $operation['parameters'] : null;

        self::validateSection(
            'params',
            $payload['params'] ?? null,
            $source['params'] ?? null,
            static fn (): ?array => self::collectParameterSchema($parameters, 'path'),
            $root,
            $issues,
            $data,
        );
        self::validateSection(
            'query',
            $payload['query'] ?? null,
            $source['query'] ?? null,
            static fn (): ?array => self::collectParameterSchema($parameters, 'query'),
            $root,
            $issues,
            $data,
        );
        self::validateSection(
            'headers',
            $payload['headers'] ?? null,
            $source['headers'] ?? null,
            static fn (): ?array => self::collectParameterSchema($parameters, 'header'),
            $root,
            $issues,
            $data,
        );
        self::validateBody(
            $payload['body'] ?? null,
            array_key_exists('body', $payload),
            $source['body'] ?? null,
            $operation,
            $root,
            $issues,
            $data,
        );

        if ($issues !== []) {
            return ['success' => false, 'errors' => $issues];
        }

        return ['success' => true, 'data' => $data];
    }

    /**
     * Create a `GET /openapi.json` handler returning `[status, headers, body]`.
     *
     * @param  array<string,mixed>  $doc
     * @param  array{pretty?:bool,contentType?:string}  $options
     * @return Closure(array{method?:string}):array{status:int,headers:array<string,string>,body:string}
     */
    public static function createOpenApiHandler(array $doc, array $options = []): Closure
    {
        $contentType = $options['contentType'] ?? 'application/json; charset=utf-8';
        $flags = JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES;
        if (($options['pretty'] ?? false) === true) {
            $flags |= JSON_PRETTY_PRINT;
        }
        $normalized = self::prepareDocForJson($doc);
        $body = json_encode($normalized, $flags);

        return static function (array $req) use ($contentType, $body): array {
            $method = strtoupper($req['method'] ?? 'GET');
            if ($method !== 'GET' && $method !== 'HEAD') {
                return [
                    'status' => 405,
                    'headers' => ['Allow' => 'GET, HEAD'],
                    'body' => 'Method Not Allowed',
                ];
            }

            return [
                'status' => 200,
                'headers' => ['Content-Type' => $contentType],
                'body' => $method === 'HEAD' ? '' : $body,
            ];
        };
    }

    /**
     * @param  array<string,mixed>  $doc
     * @return array<string,mixed>
     */
    private static function prepareDocForJson(array $doc): array
    {
        if (isset($doc['paths']) && is_array($doc['paths']) && $doc['paths'] === []) {
            $doc['paths'] = new stdClass;
        }
        if (isset($doc['components']) && is_array($doc['components'])) {
            foreach (['schemas', 'parameters', 'responses', 'requestBodies', 'securitySchemes'] as $section) {
                if (isset($doc['components'][$section]) && is_array($doc['components'][$section]) && $doc['components'][$section] === []) {
                    $doc['components'][$section] = new stdClass;
                }
            }
        }

        return $doc;
    }

    /**
     * @param  'params'|'query'|'headers'  $section
     * @param  array<string,mixed>|null  $value
     * @param  callable():(?array<string,mixed>)  $buildJsonSchema
     * @param  list<ValidationIssue>  $issues
     * @param  array<string,mixed>  $data
     */
    private static function validateSection(
        string $section,
        ?array $value,
        mixed $source,
        callable $buildJsonSchema,
        mixed $root,
        array &$issues,
        array &$data,
    ): void {
        $supplied = $value ?? [];
        if (self::isZodSchema($source)) {
            $result = self::callSafeParse($source, $supplied);
            if ($result['success'] === true) {
                $data[$section] = $result['data'];
            } else {
                foreach ($result['error']['issues'] as $issue) {
                    $entry = [
                        'in' => $section,
                        'path' => implode('.', array_map(static fn (int|string $p): string => (string) $p, $issue['path'])),
                        'message' => (string) $issue['message'],
                    ];
                    if (isset($issue['code'])) {
                        $entry['code'] = $issue['code'];
                    }
                    $issues[] = $entry;
                }
            }

            return;
        }

        $schema = self::isJsonSchema($source) ? $source : $buildJsonSchema();
        if (! is_array($schema)) {
            $data[$section] = $supplied;

            return;
        }
        /** @var array<string,mixed> $schema */
        self::validateAgainstJsonSchema($supplied, $schema, [], $section, $root, $issues);
        $hasSectionIssue = false;
        foreach ($issues as $issue) {
            if ($issue['in'] === $section) {
                $hasSectionIssue = true;
                break;
            }
        }
        if (! $hasSectionIssue) {
            $data[$section] = $supplied;
        }
    }

    /**
     * @param  array<string,mixed>  $operation
     * @param  list<ValidationIssue>  $issues
     * @param  array<string,mixed>  $data
     */
    private static function validateBody(
        mixed $body,
        bool $bodyPresent,
        mixed $source,
        array $operation,
        mixed $root,
        array &$issues,
        array &$data,
    ): void {
        if (self::isZodSchema($source)) {
            $result = self::callSafeParse($source, $body);
            if ($result['success'] === true) {
                $data['body'] = $result['data'];
            } else {
                foreach ($result['error']['issues'] as $issue) {
                    $entry = [
                        'in' => 'body',
                        'path' => implode('.', array_map(static fn (int|string $p): string => (string) $p, $issue['path'])),
                        'message' => (string) $issue['message'],
                    ];
                    if (isset($issue['code'])) {
                        $entry['code'] = $issue['code'];
                    }
                    $issues[] = $entry;
                }
            }

            return;
        }

        $schema = self::isJsonSchema($source) ? $source : self::extractBodySchema($operation);
        if (! is_array($schema)) {
            if ($bodyPresent) {
                $data['body'] = $body;
            }

            return;
        }
        /** @var array<string,mixed> $schema */
        self::validateAgainstJsonSchema($body, $schema, [], 'body', $root, $issues);
        $hasBodyIssue = false;
        foreach ($issues as $issue) {
            if ($issue['in'] === 'body') {
                $hasBodyIssue = true;
                break;
            }
        }
        if (! $hasBodyIssue && $bodyPresent) {
            $data['body'] = $body;
        }
    }

    /**
     * @param  array<int,mixed>|null  $parameters
     * @return array<string,mixed>|null
     */
    private static function collectParameterSchema(?array $parameters, string $location): ?array
    {
        if ($parameters === null || $parameters === []) {
            return null;
        }
        $properties = [];
        $required = [];
        foreach ($parameters as $param) {
            if (! is_array($param) || ($param['in'] ?? null) !== $location || ! isset($param['name']) || ! is_string($param['name'])) {
                continue;
            }
            $properties[$param['name']] = is_array($param['schema'] ?? null) ? $param['schema'] : [];
            if (($param['required'] ?? false) === true) {
                $required[] = $param['name'];
            }
        }
        if ($properties === []) {
            return null;
        }
        $schema = ['type' => 'object', 'properties' => $properties];
        if ($required !== []) {
            $schema['required'] = $required;
        }

        return $schema;
    }

    /**
     * @param  array<string,mixed>  $operation
     * @return array<string,mixed>|null
     */
    private static function extractBodySchema(array $operation): ?array
    {
        $requestBody = $operation['requestBody'] ?? null;
        if (! is_array($requestBody)) {
            return null;
        }
        $content = $requestBody['content'] ?? null;
        if (! is_array($content)) {
            return null;
        }
        $json = $content['application/json'] ?? null;
        if (! is_array($json) || ! is_array($json['schema'] ?? null)) {
            return null;
        }

        return $json['schema'];
    }

    /**
     * @param  array<string,mixed>  $schema
     * @param  list<int|string>  $path
     * @param  'params'|'query'|'headers'|'body'  $section
     * @param  list<ValidationIssue>  $issues
     */
    private static function validateAgainstJsonSchema(
        mixed $value,
        array $schema,
        array $path,
        string $section,
        mixed $root,
        array &$issues,
    ): void {
        if (isset($schema['$ref']) && is_string($schema['$ref'])) {
            $resolved = self::resolveRef($root, $schema['$ref']);
            if (is_array($resolved)) {
                self::validateAgainstJsonSchema($value, $resolved, $path, $section, $root, $issues);

                return;
            }
            $issues[] = [
                'in' => $section,
                'path' => implode('.', array_map(static fn (int|string $p): string => (string) $p, $path)),
                'message' => 'unresolvable $ref: '.$schema['$ref'],
                'code' => 'unresolved_ref',
            ];

            return;
        }

        if (isset($schema['allOf']) && is_array($schema['allOf'])) {
            foreach ($schema['allOf'] as $sub) {
                if (is_array($sub)) {
                    self::validateAgainstJsonSchema($value, $sub, $path, $section, $root, $issues);
                }
            }
        }

        if (isset($schema['anyOf']) && is_array($schema['anyOf'])) {
            $matched = false;
            foreach ($schema['anyOf'] as $sub) {
                if (! is_array($sub)) {
                    continue;
                }
                $bag = [];
                self::validateAgainstJsonSchema($value, $sub, $path, $section, $root, $bag);
                if ($bag === []) {
                    $matched = true;
                    break;
                }
            }
            if (! $matched) {
                $issues[] = [
                    'in' => $section,
                    'path' => implode('.', array_map(static fn (int|string $p): string => (string) $p, $path)),
                    'message' => 'value did not match any anyOf branch',
                    'code' => 'invalid_union',
                ];
            }

            return;
        }

        if (isset($schema['oneOf']) && is_array($schema['oneOf'])) {
            $matches = 0;
            foreach ($schema['oneOf'] as $sub) {
                if (! is_array($sub)) {
                    continue;
                }
                $bag = [];
                self::validateAgainstJsonSchema($value, $sub, $path, $section, $root, $bag);
                if ($bag === []) {
                    $matches++;
                }
            }
            if ($matches !== 1) {
                $issues[] = [
                    'in' => $section,
                    'path' => implode('.', array_map(static fn (int|string $p): string => (string) $p, $path)),
                    'message' => "value matched {$matches} oneOf branches (expected exactly 1)",
                    'code' => 'invalid_union',
                ];
            }

            return;
        }

        if (array_key_exists('const', $schema) && ! self::strictJsonEqual($value, $schema['const'])) {
            $issues[] = [
                'in' => $section,
                'path' => implode('.', array_map(static fn (int|string $p): string => (string) $p, $path)),
                'message' => 'expected const '.json_encode($schema['const'], JSON_THROW_ON_ERROR),
                'code' => 'invalid_literal',
            ];

            return;
        }

        if (isset($schema['enum']) && is_array($schema['enum'])) {
            $found = false;
            foreach ($schema['enum'] as $allowed) {
                if (self::strictJsonEqual($value, $allowed)) {
                    $found = true;
                    break;
                }
            }
            if (! $found) {
                $labels = array_map(static fn (mixed $v): string => is_bool($v) ? ($v ? 'true' : 'false') : (string) $v, $schema['enum']);
                $issues[] = [
                    'in' => $section,
                    'path' => implode('.', array_map(static fn (int|string $p): string => (string) $p, $path)),
                    'message' => 'expected one of '.implode(', ', $labels),
                    'code' => 'invalid_enum_value',
                ];

                return;
            }
        }

        $type = isset($schema['type']) && is_string($schema['type']) ? $schema['type'] : null;
        if ($type !== null && ! self::matchesType($value, $type)) {
            $issues[] = [
                'in' => $section,
                'path' => implode('.', array_map(static fn (int|string $p): string => (string) $p, $path)),
                'message' => "expected type {$type}",
                'code' => 'invalid_type',
            ];

            return;
        }

        if ($type === 'object' && is_array($value)) {
            if (isset($schema['required']) && is_array($schema['required'])) {
                foreach ($schema['required'] as $key) {
                    if (! is_string($key)) {
                        continue;
                    }
                    if (! array_key_exists($key, $value)) {
                        $issues[] = [
                            'in' => $section,
                            'path' => implode('.', array_map(static fn (int|string $p): string => (string) $p, [...$path, $key])),
                            'message' => 'required',
                            'code' => 'invalid_type',
                        ];
                    }
                }
            }
            if (isset($schema['properties']) && is_array($schema['properties'])) {
                foreach ($schema['properties'] as $key => $sub) {
                    $k = (string) $key;
                    if (array_key_exists($k, $value) && is_array($sub)) {
                        self::validateAgainstJsonSchema($value[$k], $sub, [...$path, $k], $section, $root, $issues);
                    }
                }
            }
            if (($schema['additionalProperties'] ?? null) === false && isset($schema['properties']) && is_array($schema['properties'])) {
                foreach (array_keys($value) as $key) {
                    $k = (string) $key;
                    if (! array_key_exists($k, $schema['properties'])) {
                        $issues[] = [
                            'in' => $section,
                            'path' => implode('.', array_map(static fn (int|string $p): string => (string) $p, [...$path, $k])),
                            'message' => 'unexpected property',
                            'code' => 'unrecognized_keys',
                        ];
                    }
                }
            }
        }

        if ($type === 'array' && is_array($value) && isset($schema['items']) && is_array($schema['items'])) {
            foreach (array_values($value) as $i => $item) {
                self::validateAgainstJsonSchema($item, $schema['items'], [...$path, $i], $section, $root, $issues);
            }
        }

        if ($type === 'string' && is_string($value)) {
            $len = intdiv(strlen(mb_convert_encoding($value, 'UTF-16LE', 'UTF-8')), 2);
            if (isset($schema['minLength']) && is_numeric($schema['minLength']) && $len < (int) $schema['minLength']) {
                $issues[] = [
                    'in' => $section,
                    'path' => implode('.', array_map(static fn (int|string $p): string => (string) $p, $path)),
                    'message' => 'string shorter than '.$schema['minLength'],
                    'code' => 'too_small',
                ];
            }
            if (isset($schema['maxLength']) && is_numeric($schema['maxLength']) && $len > (int) $schema['maxLength']) {
                $issues[] = [
                    'in' => $section,
                    'path' => implode('.', array_map(static fn (int|string $p): string => (string) $p, $path)),
                    'message' => 'string longer than '.$schema['maxLength'],
                    'code' => 'too_big',
                ];
            }
            if (isset($schema['pattern']) && is_string($schema['pattern']) && $schema['pattern'] !== '') {
                $delim = '~';
                $regex = $delim.str_replace($delim, '\\'.$delim, $schema['pattern']).$delim.'u';
                if (@preg_match($regex, $value) !== 1) {
                    $issues[] = [
                        'in' => $section,
                        'path' => implode('.', array_map(static fn (int|string $p): string => (string) $p, $path)),
                        'message' => 'does not match pattern '.$schema['pattern'],
                        'code' => 'invalid_string',
                    ];
                }
            }
        }

        if (($type === 'number' || $type === 'integer') && (is_int($value) || is_float($value))) {
            if (isset($schema['minimum']) && is_numeric($schema['minimum']) && $value < $schema['minimum']) {
                $issues[] = [
                    'in' => $section,
                    'path' => implode('.', array_map(static fn (int|string $p): string => (string) $p, $path)),
                    'message' => 'value < minimum '.$schema['minimum'],
                    'code' => 'too_small',
                ];
            }
            if (isset($schema['maximum']) && is_numeric($schema['maximum']) && $value > $schema['maximum']) {
                $issues[] = [
                    'in' => $section,
                    'path' => implode('.', array_map(static fn (int|string $p): string => (string) $p, $path)),
                    'message' => 'value > maximum '.$schema['maximum'],
                    'code' => 'too_big',
                ];
            }
        }
    }

    private static function matchesType(mixed $value, string $type): bool
    {
        return match ($type) {
            'string' => is_string($value),
            'number' => (is_int($value) || is_float($value)) && is_finite((float) $value),
            'integer' => is_int($value) || (is_float($value) && is_finite($value) && floor($value) === $value),
            'boolean' => is_bool($value),
            'null' => $value === null,
            'array' => is_array($value) && array_is_list($value),
            'object' => is_array($value) && ($value === [] || ! array_is_list($value)),
            default => false,
        };
    }

    private static function strictJsonEqual(mixed $a, mixed $b): bool
    {
        if ((is_int($a) || is_float($a)) && (is_int($b) || is_float($b))) {
            return (float) $a === (float) $b;
        }

        return $a === $b;
    }

    /**
     * @return list<array<string,mixed>>
     */
    private static function schemaToParameters(mixed $input, string $location, bool $forceRequired): array
    {
        if ($input === null) {
            return [];
        }
        $json = self::toJsonSchema($input);
        if (($json['type'] ?? null) !== 'object' || ! isset($json['properties']) || ! is_array($json['properties'])) {
            return [];
        }
        $requiredSet = [];
        if (isset($json['required']) && is_array($json['required'])) {
            foreach ($json['required'] as $req) {
                if (is_string($req)) {
                    $requiredSet[$req] = true;
                }
            }
        }
        $result = [];
        foreach ($json['properties'] as $name => $propSchema) {
            if (! is_array($propSchema)) {
                continue;
            }
            $param = [
                'name' => (string) $name,
                'in' => $location,
                'required' => $forceRequired || isset($requiredSet[(string) $name]),
                'schema' => $propSchema,
            ];
            if (isset($propSchema['description']) && is_string($propSchema['description'])) {
                $param['description'] = $propSchema['description'];
            }
            $result[] = $param;
        }

        return $result;
    }

    /** @return array<string,mixed> */
    private static function buildRequestBody(mixed $input, string $contentType, ?string $description): array
    {
        $schema = self::toJsonSchema($input);
        $out = [
            'required' => true,
        ];
        if ($description !== null && $description !== '') {
            $out['description'] = $description;
        }
        $out['content'] = [
            $contentType => ['schema' => $schema],
        ];

        return $out;
    }

    /** @return array<int|string,array<string,mixed>> */
    private static function buildResponses(mixed $responses): array
    {
        if (! is_array($responses) || $responses === []) {
            return ['200' => ['description' => 'OK']];
        }
        $out = [];
        foreach ($responses as $code => $value) {
            $out[(string) $code] = self::buildResponse($value);
        }

        return $out;
    }

    /** @return array<string,mixed> */
    private static function buildResponse(mixed $value): array
    {
        if ($value === null) {
            return ['description' => 'OK'];
        }
        if (self::isZodSchema($value) || self::isJsonSchema($value)) {
            return [
                'description' => 'OK',
                'content' => [
                    'application/json' => ['schema' => self::toJsonSchema($value)],
                ],
            ];
        }
        if (is_array($value) && self::isResponseInput($value)) {
            $out = [
                'description' => isset($value['description']) && is_string($value['description']) ? $value['description'] : 'OK',
            ];
            if (isset($value['body'])) {
                $contentType = isset($value['contentType']) && is_string($value['contentType']) ? $value['contentType'] : 'application/json';
                $out['content'] = [
                    $contentType => ['schema' => self::toJsonSchema($value['body'])],
                ];
            }
            if (isset($value['headers']) && is_array($value['headers'])) {
                $out['headers'] = $value['headers'];
            }

            return $out;
        }

        return ['description' => 'OK'];
    }

    /** @param array<mixed> $value */
    private static function isResponseInput(array $value): bool
    {
        if ($value !== [] && array_is_list($value)) {
            return false;
        }

        return array_key_exists('body', $value)
            || array_key_exists('description', $value)
            || array_key_exists('contentType', $value)
            || array_key_exists('headers', $value);
    }

    /** @return array<string,mixed> */
    private static function toJsonSchema(mixed $input): array
    {
        if ($input === null) {
            return [];
        }
        if (self::isZodSchema($input)) {
            return self::zodToJsonSchema($input);
        }
        if (self::isJsonSchema($input)) {
            /** @var array<string,mixed> $input */
            return $input;
        }

        return [];
    }

    /**
     * @param  array<string,mixed>  $schema
     * @return array<string,mixed>
     */
    private static function stripSchemaTag(array $schema): array
    {
        unset($schema['$schema']);

        return $schema;
    }

    /** @param array<string,mixed> $operation */
    private static function operationKey(array $operation): string
    {
        return hash('sha256', json_encode($operation, JSON_THROW_ON_ERROR));
    }

    /** @return array{success:true,data:mixed}|array{success:false,error:array{issues:list<array{path:list<int|string>,message:string,code?:string}>}} */
    private static function callSafeParse(mixed $schema, mixed $input): array
    {
        if (is_object($schema) && method_exists($schema, 'safeParse')) {
            /** @var array{success:true,data:mixed}|array{success:false,error:array{issues:list<array{path:list<int|string>,message:string,code?:string}>}} $res */
            $res = $schema->safeParse($input);

            return $res;
        }
        if (is_array($schema) && isset($schema['safeParse']) && is_callable($schema['safeParse'])) {
            /** @var array{success:true,data:mixed}|array{success:false,error:array{issues:list<array{path:list<int|string>,message:string,code?:string}>}} $res */
            $res = ($schema['safeParse'])($input);

            return $res;
        }

        throw new TypeError('Invalid schema object');
    }
}
