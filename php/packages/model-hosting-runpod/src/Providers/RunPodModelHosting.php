<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\ConfigurationError;
use Molecule\Core\ModelHosting;
use RuntimeException;
use Throwable;

final class RunPodModelHosting
{
    public const string RUNPOD_REST = 'https://rest.runpod.io/v1';

    public const string RUNPOD_GRAPHQL = 'https://api.runpod.io/graphql';

    /** @var list<array{id:string,vramGb:int}> */
    public const array GPU_POOLS = [
        ['id' => 'AMPERE_16', 'vramGb' => 16],
        ['id' => 'AMPERE_24', 'vramGb' => 24],
        ['id' => 'ADA_24', 'vramGb' => 24],
        ['id' => 'AMPERE_48', 'vramGb' => 48],
        ['id' => 'ADA_48_PRO', 'vramGb' => 48],
        ['id' => 'AMPERE_80', 'vramGb' => 80],
        ['id' => 'ADA_80_PRO', 'vramGb' => 80],
    ];

    /** @var array{accelerators:list<string>,regions:list<string>,scaleToZero:bool,idleTimeoutRange:array{0:int,1:int},platformAuth:bool,coldStartHint:string} */
    public const array CAPABILITIES = [
        'accelerators' => ['AMPERE_16', 'AMPERE_24', 'ADA_24', 'AMPERE_48', 'ADA_48_PRO', 'AMPERE_80', 'ADA_80_PRO'],
        'regions' => ['us', 'eu', 'US', 'CZ', 'FR', 'GB', 'NO', 'RO'],
        'scaleToZero' => true,
        'idleTimeoutRange' => [1, 3600],
        'platformAuth' => true,
        'coldStartHint' => "FlashBoot \"reduces cold starts\" (no number published); retry \"no workers available\" 3\u{00D7} 5\u{2013}10 s apart",
    ];

    private const int DEFAULT_TIMEOUT_MS = 1_200_000;

    public readonly string $name;

    /** @var array{accelerators:list<string>,regions:list<string>,scaleToZero:bool,idleTimeoutRange:array{0:int,1:int},platformAuth:bool,coldStartHint:string} */
    public readonly array $capabilities;

    /** @var array<string,mixed> */
    private array $config;

    private ClientInterface $http;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], ?ClientInterface $http = null)
    {
        $this->name = 'runpod';
        $this->capabilities = self::CAPABILITIES;
        $this->config = $config;
        $this->http = $http ?? new Client;
    }

    public static function toGraphQLLiteral(mixed $value): string
    {
        if ($value === null) {
            return 'null';
        }
        if (is_array($value)) {
            if (array_is_list($value)) {
                return '['.implode(', ', array_map(self::toGraphQLLiteral(...), $value)).']';
            }
            $fields = [];
            foreach ($value as $k => $v) {
                $key = (string) $k;
                if (preg_match('/^[A-Za-z_][A-Za-z0-9_]*$/D', $key) !== 1) {
                    throw new RuntimeException('Invalid GraphQL input field name');
                }
                $fields[] = "{$key}: ".self::toGraphQLLiteral($v);
            }

            return '{ '.implode(', ', $fields).' }';
        }

        return json_encode($value, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }

    /** @param array<string,mixed> $spec */
    public static function gpuIdsFor(array $spec): string
    {
        $a = is_array($spec['accelerator'] ?? null) ? $spec['accelerator'] : [];
        if (($a['kind'] ?? null) !== 'gpu') {
            throw new RuntimeException('model-hosting (runpod): GPU only here');
        }
        if (is_string($a['model'] ?? null) && $a['model'] !== '') {
            return $a['model'];
        }
        $minVram = is_numeric($a['minVramGb'] ?? null) ? (float) $a['minVramGb'] : 0.0;
        $fit = array_values(array_filter(self::GPU_POOLS, static fn (array $g): bool => $g['vramGb'] >= $minVram));
        if ($fit === []) {
            $rendered = floor($minVram) === $minVram ? (string) (int) $minVram : (string) $minVram;
            throw new RuntimeException("model-hosting (runpod): no GPU pool with \u{2265} {$rendered} GB");
        }
        $smallest = $fit[0]['vramGb'];
        $ids = array_map(
            static fn (array $g): string => $g['id'],
            array_values(array_filter($fit, static fn (array $g): bool => $g['vramGb'] === $smallest)),
        );

        return implode(',', $ids);
    }

    /**
     * @param  array<string,mixed>  $spec
     * @return array<string,mixed>
     */
    public static function toTemplate(array $spec, int $diskGb): array
    {
        $port = (int) ($spec['port'] ?? 0);
        $env = array_merge(
            is_array($spec['env'] ?? null) ? $spec['env'] : [],
            is_array($spec['secretEnv'] ?? null) ? $spec['secretEnv'] : [],
            [
                'PORT' => (string) $port,
                'PORT_HEALTH' => (string) $port,
                'HEALTH_CHECK_PATH' => (string) ($spec['healthPath'] ?? '/health'),
            ],
        );

        $out = [
            'name' => ((string) ($spec['name'] ?? '')).'-template',
            'imageName' => (string) ($spec['image'] ?? ''),
            'isServerless' => true,
            'containerDiskInGb' => $diskGb,
            'env' => $env,
            'ports' => ["{$port}/http"],
        ];
        if (is_array($spec['command'] ?? null) && $spec['command'] !== []) {
            $out['dockerStartCmd'] = array_values(array_map(static fn (mixed $c): string => (string) $c, $spec['command']));
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $spec
     * @param  array<string,mixed>  $opts
     * @return array<string,mixed>
     */
    public function deploy(array $spec, array $opts = []): array
    {
        ModelHosting::assertDeployable($spec, $this->capabilities, $this->name);
        $gpuIds = self::gpuIdsFor($spec);
        $diskGb = is_numeric($this->config['containerDiskGb'] ?? null) ? (int) $this->config['containerDiskGb'] : 20;
        $template = self::toTemplate($spec, $diskGb);

        $existingTemplate = null;
        foreach ($this->listTemplates() as $t) {
            if (($t['name'] ?? null) === $template['name']) {
                $existingTemplate = $t;
                break;
            }
        }
        if ($existingTemplate !== null) {
            $templateId = (string) ($existingTemplate['id'] ?? '');
            $this->rest('PATCH', '/templates/'.rawurlencode($templateId), $template);
        } else {
            $created = $this->rest('POST', '/templates', $template);
            if (! is_array($created) || ! is_string($created['id'] ?? null) || $created['id'] === '') {
                throw new RunPodApiError('RunPod did not return a template ID', 502);
            }
            $templateId = $created['id'];
        }

        /** @var array<string,mixed> $scaling */
        $scaling = is_array($spec['scaling'] ?? null) ? $spec['scaling'] : [];
        $scalerValue = ! empty($scaling['concurrency']) ? (int) $scaling['concurrency'] : 1;
        $specName = (string) ($spec['name'] ?? '');

        $existing = null;
        foreach ($this->listEndpoints() as $e) {
            if (($e['name'] ?? null) === $specName) {
                $existing = $e;
                break;
            }
        }

        if ($existing !== null) {
            $id = (string) ($existing['id'] ?? '');
            if (is_callable($opts['log'] ?? null)) {
                ($opts['log'])("runpod: updating endpoint {$id}");
            }
            $this->rest('PATCH', '/endpoints/'.rawurlencode($id), [
                'templateId' => $templateId,
                'workersMin' => (int) ($scaling['minInstances'] ?? 0),
                'workersMax' => (int) ($scaling['maxInstances'] ?? 1),
                'idleTimeout' => (int) ($scaling['idleTimeoutSeconds'] ?? 5),
                'scalerType' => 'REQUEST_COUNT',
                'scalerValue' => $scalerValue,
            ]);
        } else {
            if (is_callable($opts['log'] ?? null)) {
                ($opts['log'])("runpod: creating load-balancing endpoint {$specName}");
            }
            $createdEp = $this->createLoadBalancingEndpoint([
                'name' => $specName,
                'templateId' => $templateId,
                'gpuIds' => $gpuIds,
                'locations' => $this->locations((string) ($spec['region'] ?? '')),
                'workersMin' => (int) ($scaling['minInstances'] ?? 0),
                'workersMax' => (int) ($scaling['maxInstances'] ?? 1),
                'idleTimeout' => (int) ($scaling['idleTimeoutSeconds'] ?? 5),
                'scalerType' => 'REQUEST_COUNT',
                'scalerValue' => $scalerValue,
                'flashBootType' => 'FLASHBOOT',
            ]);
            $id = $createdEp['id'];
        }

        $url = $this->urlOf($id);
        $timeoutMs = is_numeric($opts['timeoutMs'] ?? null) ? (int) $opts['timeoutMs'] : self::DEFAULT_TIMEOUT_MS;
        $deadline = (microtime(true) * 1000.0) + $timeoutMs;
        $interval = max(0, is_numeric($this->config['pollIntervalMs'] ?? null) ? (int) $this->config['pollIntervalMs'] : 5000);
        $healthPath = (string) ($spec['healthPath'] ?? '/health');
        $lastError = 'no health response';

        while ((microtime(true) * 1000.0) < $deadline) {
            try {
                $remainingSec = max(0.001, min(10.0, ($deadline - (microtime(true) * 1000.0)) / 1000.0));
                $res = $this->http->request('GET', $url.$healthPath, [
                    'headers' => ['authorization' => 'Bearer '.$this->key()],
                    'allow_redirects' => false,
                    'http_errors' => false,
                    'timeout' => $remainingSec,
                ]);
                $status = $res->getStatusCode();
                if ($status >= 200 && $status < 300) {
                    if (is_callable($opts['log'] ?? null)) {
                        ($opts['log'])('runpod: ready');
                    }

                    return array_merge($this->toEndpoint(['id' => $id, 'name' => $specName], $spec), ['status' => 'ready']);
                }
                $lastError = "health {$status}";
            } catch (Throwable) {
                $lastError = 'health request failed';
            }
            $remainingMs = $deadline - (microtime(true) * 1000.0);
            $sleepMs = (int) max(0, min($interval, $remainingMs));
            if ($sleepMs > 0) {
                usleep($sleepMs * 1000);
            }
        }

        return array_merge($this->toEndpoint(['id' => $id, 'name' => $specName], $spec), [
            'status' => 'failed',
            'error' => "not healthy before the timeout ({$lastError})",
        ]);
    }

    /** @return array<string,mixed>|null */
    public function get(string $id): ?array
    {
        $ep = $this->rest('GET', '/endpoints/'.rawurlencode($id).'?includeWorkers=true');

        return is_array($ep) ? $this->toEndpoint($ep) : null;
    }

    /** @return list<array<string,mixed>> */
    public function list(): array
    {
        return array_map(fn (array $e): array => $this->toEndpoint($e), $this->listEndpoints());
    }

    /**
     * @param  array<string,mixed>  $scaling
     * @return array<string,mixed>
     */
    public function scale(string $id, array $scaling): array
    {
        $body = [
            'workersMin' => (int) ($scaling['minInstances'] ?? 0),
            'workersMax' => (int) ($scaling['maxInstances'] ?? 1),
            'idleTimeout' => max(1, min(3600, (int) ($scaling['idleTimeoutSeconds'] ?? 5))),
        ];
        if (! empty($scaling['concurrency'])) {
            $body['scalerValue'] = (int) $scaling['concurrency'];
        }
        $ep = $this->rest('PATCH', '/endpoints/'.rawurlencode($id), $body);
        if (! is_array($ep)) {
            throw new RuntimeException("model-hosting (runpod): no endpoint {$id}");
        }

        return $this->toEndpoint($ep);
    }

    public function remove(string $id): void
    {
        $ep = $this->rest('GET', '/endpoints/'.rawurlencode($id).'?includeWorkers=true');
        if (! is_array($ep)) {
            return;
        }
        $this->rest('PATCH', '/endpoints/'.rawurlencode($id), ['workersMin' => 0, 'workersMax' => 0]);
        $this->rest('DELETE', '/endpoints/'.rawurlencode($id));
        if (is_string($ep['templateId'] ?? null) && $ep['templateId'] !== '') {
            $this->rest('DELETE', '/templates/'.rawurlencode($ep['templateId']));
        }
    }

    /** @return array<string,string> */
    public function authHeaders(string $id): array
    {
        return ['authorization' => 'Bearer '.$this->key()];
    }

    private function key(): string
    {
        $key = is_string($this->config['apiKey'] ?? null) && $this->config['apiKey'] !== ''
            ? $this->config['apiKey']
            : self::envString('RUNPOD_API_KEY');
        if ($key === null || $key === '') {
            throw new ConfigurationError('RUNPOD_API_KEY is not set — RunPod model hosting is disabled.');
        }

        return $key;
    }

    private function urlOf(string $id): string
    {
        $tpl = is_string($this->config['endpointUrlTemplate'] ?? null) && $this->config['endpointUrlTemplate'] !== ''
            ? $this->config['endpointUrlTemplate']
            : 'https://{id}.api.runpod.ai';

        return str_replace('{id}', $id, $tpl);
    }

    private function locations(string $region): string
    {
        if ($region === 'us') {
            return is_string($this->config['usLocations'] ?? null) && $this->config['usLocations'] !== '' ? $this->config['usLocations'] : 'US';
        }
        if ($region === 'eu') {
            return is_string($this->config['euLocations'] ?? null) && $this->config['euLocations'] !== '' ? $this->config['euLocations'] : 'CZ,FR,GB,NO,RO';
        }

        return $region;
    }

    /**
     * @param  array<string,mixed>  $ep
     * @param  array<string,mixed>|null  $spec
     * @return array<string,mixed>
     */
    private function toEndpoint(array $ep, ?array $spec = null): array
    {
        $workers = is_array($ep['workers'] ?? null) ? count($ep['workers']) : null;
        $gpuTypeIds = is_array($ep['gpuTypeIds'] ?? null) ? $ep['gpuTypeIds'] : [];
        $pool = null;
        foreach (self::GPU_POOLS as $g) {
            if (in_array($g['id'], $gpuTypeIds, true)) {
                $pool = $g;
                break;
            }
        }
        $dataCenters = is_array($ep['dataCenterIds'] ?? null) ? array_map(static fn (mixed $d): string => (string) $d, $ep['dataCenterIds']) : [];
        $defaultAccel = [
            'kind' => 'gpu',
            'minVramGb' => $pool !== null ? $pool['vramGb'] : 16,
        ];
        if ($pool !== null) {
            $defaultAccel['model'] = $pool['id'];
        }

        $out = [
            'id' => (string) ($ep['id'] ?? ''),
            'name' => (string) ($ep['name'] ?? ''),
            'provider' => 'runpod',
            'url' => $this->urlOf((string) ($ep['id'] ?? '')),
            'status' => $workers === 0 ? 'scaled-to-zero' : 'ready',
            'region' => is_string($spec['region'] ?? null) ? $spec['region'] : implode(',', $dataCenters),
            'accelerator' => is_array($spec['accelerator'] ?? null) ? $spec['accelerator'] : $defaultAccel,
            'scaling' => is_array($spec['scaling'] ?? null) ? $spec['scaling'] : [
                'minInstances' => (int) ($ep['workersMin'] ?? 0),
                'maxInstances' => (int) ($ep['workersMax'] ?? 1),
                'idleTimeoutSeconds' => (int) ($ep['idleTimeout'] ?? 5),
            ],
        ];
        if (is_string($ep['createdAt'] ?? null) && $ep['createdAt'] !== '') {
            $out['createdAt'] = $ep['createdAt'];
        }

        return $out;
    }

    /** @return list<array<string,mixed>> */
    private function listTemplates(): array
    {
        $res = $this->rest('GET', '/templates');
        if (! is_array($res)) {
            return [];
        }

        return array_values(array_filter($res, 'is_array'));
    }

    /** @return list<array<string,mixed>> */
    private function listEndpoints(): array
    {
        $res = $this->rest('GET', '/endpoints');
        if (! is_array($res)) {
            return [];
        }

        return array_values(array_filter($res, 'is_array'));
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array{id:string,name:string}
     */
    private function createLoadBalancingEndpoint(array $input): array
    {
        $query = 'mutation { saveEndpoint(input: '.self::toGraphQLLiteral(array_merge($input, ['type' => 'LB'])).') { id name } }';
        $graphqlUrl = is_string($this->config['graphqlUrl'] ?? null) && $this->config['graphqlUrl'] !== ''
            ? $this->config['graphqlUrl']
            : self::RUNPOD_GRAPHQL;
        $response = $this->http->request('POST', $graphqlUrl, [
            'headers' => [
                'authorization' => 'Bearer '.$this->key(),
                'content-type' => 'application/json',
            ],
            'body' => json_encode(['query' => $query], JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES),
            'allow_redirects' => false,
            'http_errors' => false,
        ]);
        $status = $response->getStatusCode();
        $decoded = json_decode((string) $response->getBody(), true);
        $json = is_array($decoded) && ! array_is_list($decoded) ? $decoded : [];
        if ($status < 200 || $status >= 300 || ! empty($json['errors'])) {
            throw new RunPodApiError("RunPod GraphQL setup failed ({$status})", $status);
        }
        $data = is_array($json['data'] ?? null) ? $json['data'] : [];
        $saved = is_array($data['saveEndpoint'] ?? null) ? $data['saveEndpoint'] : [];
        if (! is_string($saved['id'] ?? null) || $saved['id'] === '') {
            throw new RunPodApiError('RunPod did not return an endpoint ID', 502);
        }

        return ['id' => $saved['id'], 'name' => (string) ($saved['name'] ?? '')];
    }

    /**
     * @param  array<string,mixed>|null  $body
     * @return array<mixed>|null
     */
    private function rest(string $method, string $path, ?array $body = null): ?array
    {
        $baseUrl = is_string($this->config['restBaseUrl'] ?? null) && $this->config['restBaseUrl'] !== ''
            ? $this->config['restBaseUrl']
            : self::RUNPOD_REST;
        $options = [
            'headers' => [
                'authorization' => 'Bearer '.$this->key(),
                'content-type' => 'application/json',
            ],
            'allow_redirects' => false,
            'http_errors' => false,
        ];
        if ($body !== null) {
            $options['body'] = json_encode($body, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES);
        }
        $response = $this->http->request($method, $baseUrl.$path, $options);
        $status = $response->getStatusCode();
        $text = (string) $response->getBody();
        if ($status === 404 || $status === 204) {
            return null;
        }
        if ($status < 200 || $status >= 300) {
            throw new RunPodApiError("RunPod {$method} failed ({$status})", $status);
        }
        if ($text === '') {
            return null;
        }
        try {
            $parsed = json_decode($text, true, 512, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new RunPodApiError('RunPod REST returned non-JSON data', $status);
        }

        return is_array($parsed) ? $parsed : null;
    }

    private static function envString(string $key): ?string
    {
        $v = $_ENV[$key] ?? getenv($key);

        return is_string($v) && $v !== '' ? $v : null;
    }
}
