<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\ConfigurationError;
use Molecule\Core\ModelHosting;
use RuntimeException;

final class KoyebModelHosting
{
    public const string KOYEB_API = 'https://app.koyeb.com';

    /** @var list<array{id:string,vramGb:int}> */
    public const array GPUS = [
        ['id' => 'gpu-nvidia-l4', 'vramGb' => 24],
        ['id' => 'gpu-nvidia-a100', 'vramGb' => 80],
        ['id' => 'gpu-nvidia-h100', 'vramGb' => 80],
        ['id' => 'gpu-nvidia-h200', 'vramGb' => 141],
    ];

    /** @var array{accelerators:list<string>,regions:list<string>,scaleToZero:bool,idleTimeoutRange:array{0:int,1:int},platformAuth:bool,coldStartHint:string} */
    public const array CAPABILITIES = [
        'accelerators' => ['cpu', 'gpu-nvidia-l4', 'gpu-nvidia-a100', 'gpu-nvidia-h100', 'gpu-nvidia-h200'],
        'regions' => ['us', 'eu', 'was', 'fra', 'par', 'sin', 'tyo', 'aws-us-east-1'],
        'scaleToZero' => true,
        'idleTimeoutRange' => [300, 43200],
        'platformAuth' => false,
        'coldStartHint' => 'deep sleep "typically takes 1 to 5 seconds" to wake, plus the model load',
    ];

    private const int DEFAULT_TIMEOUT_MS = 900_000;

    public readonly string $name;

    /** @var array{accelerators:list<string>,regions:list<string>,scaleToZero:bool,idleTimeoutRange:array{0:int,1:int},platformAuth:bool,coldStartHint:string} */
    public readonly array $capabilities;

    /** @var array<string,mixed> */
    private array $config;

    private ClientInterface $http;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], ?ClientInterface $http = null)
    {
        $this->name = 'koyeb';
        $this->capabilities = self::CAPABILITIES;
        $this->config = $config;
        $this->http = $http ?? new Client;
    }

    /** @param array<string,mixed> $spec */
    public static function instanceTypeFor(array $spec, string $cpuType): string
    {
        $a = is_array($spec['accelerator'] ?? null) ? $spec['accelerator'] : [];
        if (($a['kind'] ?? null) === 'cpu') {
            return $cpuType;
        }
        if (is_string($a['model'] ?? null) && $a['model'] !== '') {
            return $a['model'];
        }
        $minVram = is_numeric($a['minVramGb'] ?? null) ? (float) $a['minVramGb'] : 0.0;
        foreach (self::GPUS as $gpu) {
            if ($gpu['vramGb'] >= $minVram) {
                return $gpu['id'];
            }
        }
        $rendered = floor($minVram) === $minVram ? (string) (int) $minVram : (string) $minVram;
        throw new RuntimeException("model-hosting (koyeb): no GPU with \u{2265} {$rendered} GB");
    }

    /**
     * @param  array<string,mixed>  $spec
     * @return array<string,mixed>
     */
    public static function toDefinition(array $spec, string $region, string $cpuType): array
    {
        /** @var array<string,mixed> $scaling */
        $scaling = is_array($spec['scaling'] ?? null) ? $spec['scaling'] : [];
        $minInstances = (int) ($scaling['minInstances'] ?? 0);
        $maxInstances = (int) ($scaling['maxInstances'] ?? 1);
        $idleTimeout = (int) ($scaling['idleTimeoutSeconds'] ?? 300);

        $targets = [];
        if ($minInstances === 0) {
            $targets[] = ['sleep_idle_delay' => ['value' => $idleTimeout]];
        }
        if (! empty($scaling['concurrency'])) {
            $targets[] = ['concurrent_requests' => ['value' => (int) $scaling['concurrency']]];
        }

        $docker = ['image' => (string) ($spec['image'] ?? '')];
        if (is_array($spec['command'] ?? null) && $spec['command'] !== []) {
            $cmd = array_values(array_map(static fn (mixed $c): string => (string) $c, $spec['command']));
            $docker['entrypoint'] = array_slice($cmd, 0, 1);
            $docker['args'] = array_slice($cmd, 1);
        }

        $envMap = array_merge(
            is_array($spec['env'] ?? null) ? $spec['env'] : [],
            is_array($spec['secretEnv'] ?? null) ? $spec['secretEnv'] : [],
        );
        $env = [];
        foreach ($envMap as $k => $v) {
            $env[] = ['key' => (string) $k, 'value' => (string) $v];
        }

        $port = (int) ($spec['port'] ?? 0);
        $scalingItem = ['min' => $minInstances, 'max' => $maxInstances];
        if ($targets !== []) {
            $scalingItem['targets'] = $targets;
        }

        return [
            'name' => (string) ($spec['name'] ?? ''),
            'type' => 'WEB',
            'docker' => $docker,
            'env' => $env,
            'ports' => [['port' => $port, 'protocol' => 'http']],
            'routes' => [['port' => $port, 'path' => '/']],
            'regions' => [$region],
            'instance_types' => [['type' => self::instanceTypeFor($spec, $cpuType)]],
            'scalings' => [$scalingItem],
            'health_checks' => [['grace_period' => 300, 'http' => ['port' => $port, 'path' => (string) ($spec['healthPath'] ?? '/health')]]],
        ];
    }

    public static function statusOf(?string $status): string
    {
        return match ($status) {
            'HEALTHY' => 'ready',
            'PAUSED' => 'scaled-to-zero',
            'UNHEALTHY' => 'failed',
            'DELETING', 'DELETED' => 'removed',
            default => 'deploying',
        };
    }

    /**
     * @param  array<string,mixed>  $spec
     * @param  array<string,mixed>  $opts
     * @return array<string,mixed>
     */
    public function deploy(array $spec, array $opts = []): array
    {
        ModelHosting::assertDeployable($spec, $this->capabilities, $this->name);
        $region = $this->region((string) ($spec['region'] ?? ''));
        $cpuType = is_string($this->config['cpuInstanceType'] ?? null) && $this->config['cpuInstanceType'] !== ''
            ? $this->config['cpuInstanceType']
            : 'large';
        $definition = self::toDefinition($spec, $region, $cpuType);
        $name = (string) ($spec['name'] ?? '');

        $app = $this->findApp($name) ?? $this->createApp($name);
        $appId = (string) ($app['id'] ?? '');
        $existing = $this->findService($appId, $name);
        if (is_callable($opts['log'] ?? null)) {
            $verb = $existing !== null ? 'updating' : 'creating';
            ($opts['log'])("koyeb: {$verb} {$name} in {$region}");
        }
        $service = $existing !== null
            ? $this->updateService((string) ($existing['id'] ?? ''), $definition)
            : $this->createService($appId, $definition);

        $timeoutMs = is_numeric($opts['timeoutMs'] ?? null) ? (int) $opts['timeoutMs'] : self::DEFAULT_TIMEOUT_MS;
        $deadline = (microtime(true) * 1000.0) + $timeoutMs;
        $interval = max(0, is_numeric($this->config['pollIntervalMs'] ?? null) ? (int) $this->config['pollIntervalMs'] : 5000);
        $serviceId = (string) ($service['id'] ?? '');

        for (; ;) {
            $current = $this->getService($serviceId) ?? $service;
            $status = self::statusOf(is_string($current['status'] ?? null) ? $current['status'] : null);
            if ($status === 'ready' || $status === 'failed' || (microtime(true) * 1000.0) >= $deadline) {
                $ep = $this->toEndpoint($current, $region, $spec);
                if (is_callable($opts['log'] ?? null)) {
                    $errSuffix = is_string($ep['error'] ?? null) && $ep['error'] !== '' ? " \u{2014} {$ep['error']}" : '';
                    ($opts['log'])("koyeb: {$ep['status']}{$errSuffix}");
                }
                if ($ep['status'] === 'deploying') {
                    return array_merge($ep, ['status' => 'failed', 'error' => 'not healthy before the timeout']);
                }

                return $ep;
            }
            if ($interval > 0) {
                usleep($interval * 1000);
            }
        }
    }

    /** @return array<string,mixed>|null */
    public function get(string $id): ?array
    {
        $service = $this->getService($id);

        return $service !== null ? $this->toEndpoint($service, '') : null;
    }

    /** @return list<array<string,mixed>> */
    public function list(): array
    {
        $services = $this->listServices();
        $out = [];
        foreach ($services as $s) {
            $appId = is_string($s['app_id'] ?? null) ? $s['app_id'] : '';
            $app = $this->getApp($appId);
            if ($app !== null && ($app['name'] ?? null) === ($s['name'] ?? null)) {
                $out[] = $this->toEndpoint($s, '', null, $app);
            }
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $scaling
     * @return array<string,mixed>
     */
    public function scale(string $id, array $scaling): array
    {
        $service = $this->getService($id);
        $latestDepId = is_array($service) && is_string($service['latest_deployment_id'] ?? null) ? $service['latest_deployment_id'] : '';
        $def = $latestDepId !== '' ? $this->getDefinition($latestDepId) : null;
        if ($service === null || $def === null) {
            throw new RuntimeException("model-hosting (koyeb): no endpoint {$id}");
        }

        $minInstances = (int) ($scaling['minInstances'] ?? 0);
        $maxInstances = (int) ($scaling['maxInstances'] ?? 1);
        $idleTimeout = (int) ($scaling['idleTimeoutSeconds'] ?? 300);

        $targets = [];
        if ($minInstances === 0) {
            $targets[] = ['sleep_idle_delay' => ['value' => $idleTimeout]];
        }
        if (! empty($scaling['concurrency'])) {
            $targets[] = ['concurrent_requests' => ['value' => (int) $scaling['concurrency']]];
        }

        $scalingItem = ['min' => $minInstances, 'max' => $maxInstances];
        if ($targets !== []) {
            $scalingItem['targets'] = $targets;
        }
        $updated = $this->updateService($id, array_merge($def, ['scalings' => [$scalingItem]]));
        $regions = is_array($def['regions'] ?? null) ? $def['regions'] : [];
        $region = is_string($regions[0] ?? null) ? $regions[0] : '';

        return $this->toEndpoint($updated, $region);
    }

    public function remove(string $id): void
    {
        $service = $this->getService($id);
        if ($service !== null && is_string($service['app_id'] ?? null)) {
            $this->apiCall('DELETE', '/v1/apps/'.$service['app_id']);
        }
    }

    /** @return array<string,string> */
    public function authHeaders(string $id): array
    {
        return [];
    }

    private function token(): string
    {
        $token = is_string($this->config['apiToken'] ?? null) && $this->config['apiToken'] !== ''
            ? $this->config['apiToken']
            : self::envString('KOYEB_API_TOKEN');
        if ($token === null || $token === '') {
            throw new ConfigurationError('KOYEB_API_TOKEN is not set — Koyeb model hosting is disabled.');
        }

        return $token;
    }

    private function region(string $region): string
    {
        if ($region === 'us') {
            return is_string($this->config['usRegion'] ?? null) && $this->config['usRegion'] !== '' ? $this->config['usRegion'] : 'was';
        }
        if ($region === 'eu') {
            return is_string($this->config['euRegion'] ?? null) && $this->config['euRegion'] !== '' ? $this->config['euRegion'] : 'fra';
        }

        return $region;
    }

    /**
     * @param  array<string,mixed>  $service
     * @param  array<string,mixed>|null  $spec
     * @param  array<string,mixed>|null  $knownApp
     * @return array<string,mixed>
     */
    private function toEndpoint(array $service, string $region, ?array $spec = null, ?array $knownApp = null): array
    {
        $appId = is_string($service['app_id'] ?? null) ? $service['app_id'] : '';
        $app = $knownApp ?? $this->getApp($appId);
        $domains = is_array($app['domains'] ?? null) ? $app['domains'] : [];
        $domain = '';
        foreach ($domains as $d) {
            if (is_array($d) && is_string($d['name'] ?? null) && $d['name'] !== '') {
                $domain = $d['name'];
                break;
            }
        }

        $accelerator = is_array($spec['accelerator'] ?? null) ? $spec['accelerator'] : null;
        $scaling = is_array($spec['scaling'] ?? null) ? $spec['scaling'] : null;

        if ($accelerator === null || $scaling === null) {
            $depId = is_string($service['latest_deployment_id'] ?? null) ? $service['latest_deployment_id'] : '';
            $def = $depId !== '' ? $this->getDefinition($depId) : null;
            $instTypes = is_array($def['instance_types'] ?? null) ? $def['instance_types'] : [];
            $firstType = is_array($instTypes[0] ?? null) && is_string($instTypes[0]['type'] ?? null) ? $instTypes[0]['type'] : '';

            $matchedGpu = null;
            foreach (self::GPUS as $gpu) {
                if ($gpu['id'] === $firstType) {
                    $matchedGpu = $gpu;
                    break;
                }
            }
            $accelerator ??= $matchedGpu !== null
                ? ['kind' => 'gpu', 'minVramGb' => $matchedGpu['vramGb'], 'model' => $matchedGpu['id']]
                : ['kind' => 'cpu'];

            $scalings = is_array($def['scalings'] ?? null) ? $def['scalings'] : [];
            $firstScaling = is_array($scalings[0] ?? null) ? $scalings[0] : [];
            $targets = is_array($firstScaling['targets'] ?? null) ? $firstScaling['targets'] : [];
            $idle = 300;
            foreach ($targets as $t) {
                if (is_array($t) && is_array($t['sleep_idle_delay'] ?? null) && is_numeric($t['sleep_idle_delay']['value'] ?? null)) {
                    $idle = (int) $t['sleep_idle_delay']['value'];
                    break;
                }
            }
            $scaling ??= [
                'minInstances' => (int) ($firstScaling['min'] ?? 0),
                'maxInstances' => (int) ($firstScaling['max'] ?? 1),
                'idleTimeoutSeconds' => $idle,
            ];

            $defRegions = is_array($def['regions'] ?? null) ? $def['regions'] : [];
            if (is_string($defRegions[0] ?? null) && $defRegions[0] !== '') {
                $region = $defRegions[0];
            }
        }

        $status = self::statusOf(is_string($service['status'] ?? null) ? $service['status'] : null);
        $out = [
            'id' => (string) ($service['id'] ?? ''),
            'name' => (string) ($service['name'] ?? ''),
            'provider' => 'koyeb',
            'url' => $domain !== '' ? "https://{$domain}" : '',
            'status' => $status,
            'region' => $region,
            'accelerator' => $accelerator,
            'scaling' => $scaling,
        ];
        if (is_string($service['created_at'] ?? null) && $service['created_at'] !== '') {
            $out['createdAt'] = $service['created_at'];
        }
        if ($status === 'failed' && is_array($service['messages'] ?? null) && $service['messages'] !== []) {
            $out['error'] = 'Koyeb reported an unhealthy model service.';
        }

        return $out;
    }

    /** @return array<string,mixed>|null */
    private function findApp(string $name): ?array
    {
        $res = $this->apiCall('GET', '/v1/apps?name='.rawurlencode($name));
        $apps = is_array($res['apps'] ?? null) ? $res['apps'] : [];
        foreach ($apps as $app) {
            if (is_array($app) && ($app['name'] ?? null) === $name) {
                return $app;
            }
        }

        return null;
    }

    /** @return array<string,mixed>|null */
    private function getApp(string $id): ?array
    {
        $res = $this->apiCall('GET', "/v1/apps/{$id}");

        return is_array($res['app'] ?? null) ? $res['app'] : null;
    }

    /** @return array<string,mixed> */
    private function createApp(string $name): array
    {
        $res = $this->apiCall('POST', '/v1/apps', ['name' => $name]);

        return is_array($res['app'] ?? null) ? $res['app'] : [];
    }

    /** @return array<string,mixed>|null */
    private function findService(string $appId, string $name): ?array
    {
        $res = $this->apiCall('GET', '/v1/services?app_id='.rawurlencode($appId).'&name='.rawurlencode($name));
        $services = is_array($res['services'] ?? null) ? $res['services'] : [];
        foreach ($services as $svc) {
            if (is_array($svc) && ($svc['name'] ?? null) === $name) {
                return $svc;
            }
        }

        return null;
    }

    /** @return list<array<string,mixed>> */
    private function listServices(): array
    {
        $out = [];
        for ($offset = 0; ; $offset += 100) {
            $res = $this->apiCall('GET', "/v1/services?limit=100&offset={$offset}");
            $page = is_array($res['services'] ?? null) ? $res['services'] : [];
            foreach ($page as $svc) {
                if (is_array($svc)) {
                    $out[] = $svc;
                }
            }
            if (empty($res['has_next']) || $page === []) {
                return $out;
            }
        }
    }

    /** @return array<string,mixed>|null */
    private function getService(string $id): ?array
    {
        $res = $this->apiCall('GET', "/v1/services/{$id}");

        return is_array($res['service'] ?? null) ? $res['service'] : null;
    }

    /**
     * @param  array<string,mixed>  $definition
     * @return array<string,mixed>
     */
    private function createService(string $appId, array $definition): array
    {
        $res = $this->apiCall('POST', '/v1/services', ['app_id' => $appId, 'definition' => $definition]);

        return is_array($res['service'] ?? null) ? $res['service'] : [];
    }

    /** @return array<string,mixed>|null */
    private function getDefinition(string $id): ?array
    {
        $res = $this->apiCall('GET', "/v1/deployments/{$id}");
        $dep = is_array($res['deployment'] ?? null) ? $res['deployment'] : [];

        return is_array($dep['definition'] ?? null) ? $dep['definition'] : null;
    }

    /**
     * @param  array<string,mixed>  $definition
     * @return array<string,mixed>
     */
    private function updateService(string $id, array $definition): array
    {
        $res = $this->apiCall('PUT', "/v1/services/{$id}", ['definition' => $definition]);

        return is_array($res['service'] ?? null) ? $res['service'] : [];
    }

    /**
     * @param  array<string,mixed>|null  $body
     * @return array<string,mixed>|null
     */
    private function apiCall(string $method, string $path, ?array $body = null): ?array
    {
        $baseUrl = is_string($this->config['apiBaseUrl'] ?? null) && $this->config['apiBaseUrl'] !== ''
            ? $this->config['apiBaseUrl']
            : self::KOYEB_API;
        $options = [
            'headers' => [
                'authorization' => 'Bearer '.$this->token(),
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
        if ($status === 404) {
            return null;
        }
        $decoded = json_decode((string) $response->getBody(), true);
        $json = is_array($decoded) && ! array_is_list($decoded) ? $decoded : [];
        if ($status < 200 || $status >= 300) {
            $code = is_string($json['code'] ?? null) && preg_match('/^[a-zA-Z0-9_]{1,50}$/D', $json['code']) === 1
                ? $json['code']
                : null;
            throw new KoyebApiError("Koyeb {$method} failed ({$status})", $status, $code);
        }

        return $json;
    }

    private static function envString(string $key): ?string
    {
        $v = $_ENV[$key] ?? getenv($key);

        return is_string($v) && $v !== '' ? $v : null;
    }
}
