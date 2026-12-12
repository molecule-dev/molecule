<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\ConfigurationError;
use Molecule\Core\ModelHosting;
use RuntimeException;

final class CloudRunModelHosting
{
    public const string CLOUD_RUN_API = 'https://run.googleapis.com';

    public const string GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

    public const string CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

    public const string MANAGED_LABEL = 'molecule-model-hosting';

    /** @var list<string> */
    public const array CLOUD_RUN_GPU_REGIONS = [
        'asia-southeast1',
        'asia-south1',
        'europe-west1',
        'europe-west4',
        'us-central1',
        'us-east4',
    ];

    /** @var array{accelerators:list<string>,regions:list<string>,scaleToZero:bool,idleTimeoutRange:array{0:int,1:int},platformAuth:bool,coldStartHint:string} */
    public const array CAPABILITIES = [
        'accelerators' => ['cpu', 'nvidia-l4'],
        'regions' => ['us', 'eu', ...self::CLOUD_RUN_GPU_REGIONS],
        'scaleToZero' => true,
        'idleTimeoutRange' => [0, 86400],
        'platformAuth' => true,
        'coldStartHint' => 'L4 instances "start in approximately 5 seconds", plus the model load',
    ];

    private const int DEFAULT_TIMEOUT_MS = 900_000;

    public readonly string $name;

    /** @var array{accelerators:list<string>,regions:list<string>,scaleToZero:bool,idleTimeoutRange:array{0:int,1:int},platformAuth:bool,coldStartHint:string} */
    public readonly array $capabilities;

    /** @var array<string,mixed> */
    private array $config;

    private ClientInterface $http;

    /** @var array<string,array{token:string,expiresAt:float}> */
    private array $tokenCache = [];

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], ?ClientInterface $http = null)
    {
        $this->name = 'cloud-run';
        $this->capabilities = self::CAPABILITIES;
        $this->config = $config;
        $this->http = $http ?? new Client;
    }

    /**
     * @return array{client_email:string,private_key:string,private_key_id?:string}
     */
    public static function parseServiceAccountKey(?string $raw): array
    {
        if ($raw === null || $raw === '') {
            throw new ConfigurationError('GOOGLE_SERVICE_ACCOUNT_JSON is not set — Cloud Run model hosting is disabled.');
        }

        try {
            $parsed = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new RuntimeException('GOOGLE_SERVICE_ACCOUNT_JSON must contain the JSON key file contents');
        }

        if (
            ! is_array($parsed)
            || ! is_string($parsed['client_email'] ?? null)
            || $parsed['client_email'] === ''
            || ! is_string($parsed['private_key'] ?? null)
            || $parsed['private_key'] === ''
        ) {
            throw new RuntimeException('GOOGLE_SERVICE_ACCOUNT_JSON is missing client_email or private_key');
        }

        $out = [
            'client_email' => $parsed['client_email'],
            'private_key' => $parsed['private_key'],
        ];
        if (is_string($parsed['private_key_id'] ?? null) && $parsed['private_key_id'] !== '') {
            $out['private_key_id'] = $parsed['private_key_id'];
        }

        return $out;
    }

    /**
     * @param  array{client_email:string,private_key:string,private_key_id?:string}  $key
     * @param  array<string,string>  $claims
     */
    public static function signServiceAccountJwt(array $key, array $claims, string $tokenUrl, ?int $now = null): string
    {
        $ts = $now ?? time();
        $header = ['alg' => 'RS256', 'typ' => 'JWT'];
        if (isset($key['private_key_id']) && $key['private_key_id'] !== '') {
            $header['kid'] = $key['private_key_id'];
        }
        $payload = array_merge([
            'iss' => $key['client_email'],
            'aud' => $tokenUrl,
            'iat' => $ts,
            'exp' => $ts + 3600,
        ], $claims);

        $unsigned = self::b64url(json_encode($header, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES))
            .'.'.self::b64url(json_encode($payload, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES));

        $signature = '';
        $ok = @openssl_sign($unsigned, $signature, $key['private_key'], OPENSSL_ALGO_SHA256);
        if (! $ok || $signature === '') {
            throw new RuntimeException('Cloud Run service account signing failed');
        }

        return $unsigned.'.'.self::b64url($signature);
    }

    /**
     * @param  array<string,mixed>  $spec
     * @return array<string,mixed>
     */
    public static function toRunService(array $spec, ?string $runtimeServiceAccount = null): array
    {
        /** @var array<string,mixed> $accel */
        $accel = is_array($spec['accelerator'] ?? null) ? $spec['accelerator'] : [];
        $gpu = ($accel['kind'] ?? null) === 'gpu';
        $cpuVal = is_numeric($spec['cpu'] ?? null) ? (float) $spec['cpu'] : ($gpu ? 4.0 : 2.0);
        $cpu = max($cpuVal, $gpu ? 4.0 : 1.0);
        $cpuStr = floor($cpu) === $cpu ? (string) (int) $cpu : (string) $cpu;

        $memVal = is_numeric($spec['memoryMb'] ?? null) ? (int) $spec['memoryMb'] : ($gpu ? 16384 : 4096);
        $memoryMb = max($memVal, $gpu ? 16384 : 512);

        $env = [];
        foreach (['env', 'secretEnv'] as $envKey) {
            if (is_array($spec[$envKey] ?? null)) {
                foreach ($spec[$envKey] as $k => $v) {
                    $env[] = ['name' => (string) $k, 'value' => (string) $v];
                }
            }
        }

        $port = is_int($spec['port'] ?? null) ? $spec['port'] : (int) ($spec['port'] ?? 0);
        $limits = [
            'cpu' => $cpuStr,
            'memory' => "{$memoryMb}Mi",
        ];
        if ($gpu) {
            $limits['nvidia.com/gpu'] = '1';
        }

        $container = [
            'image' => (string) ($spec['image'] ?? ''),
            'ports' => [['containerPort' => $port]],
        ];
        if ($env !== []) {
            $container['env'] = $env;
        }
        if (is_array($spec['command'] ?? null) && $spec['command'] !== []) {
            $cmd = array_values(array_map(static fn (mixed $c): string => (string) $c, $spec['command']));
            $container['command'] = array_slice($cmd, 0, 1);
            $container['args'] = array_slice($cmd, 1);
        }
        $container['resources'] = [
            'limits' => $limits,
            'cpuIdle' => ! $gpu,
            'startupCpuBoost' => true,
        ];
        $container['startupProbe'] = [
            'httpGet' => ['path' => (string) ($spec['healthPath'] ?? '/health'), 'port' => $port],
            'periodSeconds' => 10,
            'timeoutSeconds' => 5,
            'failureThreshold' => 60,
        ];

        /** @var array<string,mixed> $scaling */
        $scaling = is_array($spec['scaling'] ?? null) ? $spec['scaling'] : [];
        $template = [
            'containers' => [$container],
            'scaling' => [
                'minInstanceCount' => (int) ($scaling['minInstances'] ?? 0),
                'maxInstanceCount' => (int) ($scaling['maxInstances'] ?? 1),
            ],
        ];
        if (! empty($scaling['concurrency'])) {
            $template['maxInstanceRequestConcurrency'] = (int) $scaling['concurrency'];
        }
        if ($gpu) {
            $model = is_string($accel['model'] ?? null) && $accel['model'] !== '' ? $accel['model'] : 'nvidia-l4';
            $template['nodeSelector'] = ['accelerator' => $model];
            $template['gpuZonalRedundancyDisabled'] = true;
        }
        if ($runtimeServiceAccount !== null && $runtimeServiceAccount !== '') {
            $template['serviceAccount'] = $runtimeServiceAccount;
        }

        return [
            'labels' => ['managed-by' => self::MANAGED_LABEL],
            'ingress' => 'INGRESS_TRAFFIC_ALL',
            'invokerIamDisabled' => ($spec['access'] ?? null) === 'public',
            'template' => $template,
        ];
    }

    /**
     * @param  array<string,mixed>  $service
     * @return array<string,mixed>
     */
    public static function fromRunService(array $service): array
    {
        $name = is_string($service['name'] ?? null) ? $service['name'] : '';
        $cond = is_array($service['terminalCondition'] ?? null) ? $service['terminalCondition'] : [];
        $status = 'deploying';
        if (($cond['state'] ?? null) === 'CONDITION_FAILED') {
            $status = 'failed';
        } elseif (empty($service['reconciling']) && ($cond['state'] ?? null) === 'CONDITION_SUCCEEDED') {
            $status = 'ready';
        }

        $template = is_array($service['template'] ?? null) ? $service['template'] : [];
        $containers = is_array($template['containers'] ?? null) ? $template['containers'] : [];
        $first = is_array($containers[0] ?? null) ? $containers[0] : [];
        $resources = is_array($first['resources'] ?? null) ? $first['resources'] : [];
        $limits = is_array($resources['limits'] ?? null) ? $resources['limits'] : [];
        $nodeSelector = is_array($template['nodeSelector'] ?? null) ? $template['nodeSelector'] : [];
        $accel = is_string($nodeSelector['accelerator'] ?? null) && $nodeSelector['accelerator'] !== '' ? $nodeSelector['accelerator'] : null;

        $parts = explode('/', $name);
        $shortName = $parts[count($parts) - 1];
        $region = $parts[3] ?? '';

        $scalingData = is_array($template['scaling'] ?? null) ? $template['scaling'] : [];
        $scaling = [
            'minInstances' => (int) ($scalingData['minInstanceCount'] ?? 0),
            'maxInstances' => (int) ($scalingData['maxInstanceCount'] ?? 1),
            'idleTimeoutSeconds' => 0,
        ];
        if (! empty($template['maxInstanceRequestConcurrency'])) {
            $scaling['concurrency'] = (int) $template['maxInstanceRequestConcurrency'];
        }

        $out = [
            'id' => $name,
            'name' => $shortName,
            'provider' => 'cloud-run',
            'url' => is_string($service['uri'] ?? null) ? $service['uri'] : '',
            'status' => $status,
            'region' => $region,
            'accelerator' => (! empty($limits['nvidia.com/gpu']) && $accel !== null)
                ? ['kind' => 'gpu', 'minVramGb' => 24, 'model' => $accel]
                : ['kind' => 'cpu'],
            'scaling' => $scaling,
        ];
        if (is_string($service['createTime'] ?? null) && $service['createTime'] !== '') {
            $out['createdAt'] = $service['createTime'];
        }
        if ($status === 'failed' && is_string($cond['message'] ?? null) && $cond['message'] !== '') {
            $out['error'] = 'Cloud Run reported a failed deployment.';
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
        $region = $this->region((string) ($spec['region'] ?? ''));
        $accel = is_array($spec['accelerator'] ?? null) ? $spec['accelerator'] : [];
        if (($accel['kind'] ?? null) === 'gpu' && ! in_array($region, self::CLOUD_RUN_GPU_REGIONS, true)) {
            throw new RuntimeException(
                "model-hosting (cloud-run): region {$region} has no L4 GPUs \u{2014} use one of ".implode(', ', self::CLOUD_RUN_GPU_REGIONS),
            );
        }

        $parent = 'projects/'.$this->project().'/locations/'.$region;
        $serviceId = (string) ($spec['name'] ?? '');
        $fullName = "{$parent}/services/{$serviceId}";
        $runtimeSa = is_string($this->config['runtimeServiceAccount'] ?? null) ? $this->config['runtimeServiceAccount'] : null;
        $body = self::toRunService($spec, $runtimeSa);

        $existing = $this->apiCall('GET', $fullName);
        if ($existing !== null) {
            if (is_callable($opts['log'] ?? null)) {
                ($opts['log'])("cloud-run: updating {$fullName}");
            }
            $this->apiCall('PATCH', $fullName, $body);
        } else {
            if (is_callable($opts['log'] ?? null)) {
                ($opts['log'])("cloud-run: creating {$fullName}");
            }
            $this->apiCall('POST', "{$parent}/services", $body, ['serviceId' => $serviceId]);
        }

        return $this->waitReady($fullName, $spec, $opts);
    }

    /** @return array<string,mixed>|null */
    public function get(string $id): ?array
    {
        $service = $this->apiCall('GET', $id);

        return $service !== null ? self::fromRunService($service) : null;
    }

    /** @return list<array<string,mixed>> */
    public function list(): array
    {
        $regions = array_values(array_unique([$this->region('us'), $this->region('eu')]));
        $out = [];
        foreach ($regions as $region) {
            $services = $this->listServices('projects/'.$this->project().'/locations/'.$region);
            foreach ($services as $service) {
                $labels = is_array($service['labels'] ?? null) ? $service['labels'] : [];
                if (($labels['managed-by'] ?? null) === self::MANAGED_LABEL) {
                    $out[] = self::fromRunService($service);
                }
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
        $service = $this->apiCall('GET', $id);
        if ($service === null) {
            throw new RuntimeException("model-hosting (cloud-run): no endpoint {$id}");
        }
        $template = is_array($service['template'] ?? null) ? $service['template'] : [];
        $template['scaling'] = [
            'minInstanceCount' => (int) ($scaling['minInstances'] ?? 0),
            'maxInstanceCount' => (int) ($scaling['maxInstances'] ?? 1),
        ];
        if (! empty($scaling['concurrency'])) {
            $template['maxInstanceRequestConcurrency'] = (int) $scaling['concurrency'];
        }
        $updated = array_merge($service, ['template' => $template]);
        $this->apiCall('PATCH', $id, $updated);

        return $this->get($id) ?? self::fromRunService($updated);
    }

    public function remove(string $id): void
    {
        $this->apiCall('DELETE', $id);
    }

    /** @return array<string,string> */
    public function authHeaders(string $id): array
    {
        $service = $this->apiCall('GET', $id);
        $uri = is_array($service) && is_string($service['uri'] ?? null) ? $service['uri'] : '';
        if ($uri === '') {
            throw new RuntimeException("model-hosting (cloud-run): no endpoint {$id}");
        }
        if (! empty($service['invokerIamDisabled'])) {
            return [];
        }

        return ['authorization' => 'Bearer '.$this->idToken($uri)];
    }

    /**
     * @param  array<string,mixed>  $spec
     * @param  array<string,mixed>  $opts
     * @return array<string,mixed>
     */
    private function waitReady(string $name, array $spec, array $opts): array
    {
        $timeoutMs = is_numeric($opts['timeoutMs'] ?? null) ? (int) $opts['timeoutMs'] : self::DEFAULT_TIMEOUT_MS;
        $deadline = (microtime(true) * 1000.0) + $timeoutMs;
        $interval = max(0, is_numeric($this->config['pollIntervalMs'] ?? null) ? (int) $this->config['pollIntervalMs'] : 5000);
        $last = null;

        while ((microtime(true) * 1000.0) < $deadline) {
            $service = $this->apiCall('GET', $name);
            if ($service !== null) {
                $last = array_merge(self::fromRunService($service), ['accelerator' => $spec['accelerator']]);
                if ($last['status'] !== 'deploying') {
                    if (is_callable($opts['log'] ?? null)) {
                        ($opts['log'])('cloud-run: '.$last['status']);
                    }

                    return $last;
                }
            }
            $remaining = $deadline - (microtime(true) * 1000.0);
            $sleepMs = (int) max(0, min($interval, $remaining));
            if ($sleepMs > 0) {
                usleep($sleepMs * 1000);
            }
        }

        return array_merge($last ?? self::fromRunService(['name' => $name]), [
            'status' => 'failed',
            'error' => 'not ready after '.round($timeoutMs / 1000).' s',
        ]);
    }

    private function project(): string
    {
        $project = is_string($this->config['projectId'] ?? null) && $this->config['projectId'] !== ''
            ? $this->config['projectId']
            : self::envString('GOOGLE_CLOUD_PROJECT');
        if ($project === null || $project === '') {
            throw new ConfigurationError('GOOGLE_CLOUD_PROJECT is not set — Cloud Run model hosting is disabled.');
        }

        return $project;
    }

    private function region(string $region): string
    {
        if ($region === 'us') {
            return is_string($this->config['usRegion'] ?? null) && $this->config['usRegion'] !== '' ? $this->config['usRegion'] : 'us-central1';
        }
        if ($region === 'eu') {
            return is_string($this->config['euRegion'] ?? null) && $this->config['euRegion'] !== '' ? $this->config['euRegion'] : 'europe-west4';
        }

        return $region;
    }

    private function accessToken(): string
    {
        return $this->fetchToken('scope:'.self::CLOUD_PLATFORM_SCOPE, ['scope' => self::CLOUD_PLATFORM_SCOPE], 'access_token');
    }

    private function idToken(string $audience): string
    {
        return $this->fetchToken('aud:'.$audience, ['target_audience' => $audience], 'id_token');
    }

    /** @param array<string,string> $claims */
    private function fetchToken(string $cacheKey, array $claims, string $field): string
    {
        $nowMs = microtime(true) * 1000.0;
        if (isset($this->tokenCache[$cacheKey]) && $this->tokenCache[$cacheKey]['expiresAt'] > $nowMs + 60_000.0) {
            return $this->tokenCache[$cacheKey]['token'];
        }

        $rawKey = is_string($this->config['serviceAccountJson'] ?? null)
            ? $this->config['serviceAccountJson']
            : self::envString('GOOGLE_SERVICE_ACCOUNT_JSON');
        $key = self::parseServiceAccountKey($rawKey);
        $tokenUrl = is_string($this->config['tokenUrl'] ?? null) && $this->config['tokenUrl'] !== ''
            ? $this->config['tokenUrl']
            : self::GOOGLE_TOKEN_URL;

        $assertion = self::signServiceAccountJwt($key, $claims, $tokenUrl);
        $response = $this->http->request('POST', $tokenUrl, [
            'headers' => ['content-type' => 'application/x-www-form-urlencoded'],
            'body' => http_build_query([
                'grant_type' => 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                'assertion' => $assertion,
            ]),
            'allow_redirects' => false,
            'http_errors' => false,
            'timeout' => 20,
        ]);

        $status = $response->getStatusCode();
        $decoded = json_decode((string) $response->getBody(), true);
        $body = is_array($decoded) ? $decoded : [];
        $token = $body[$field] ?? null;

        if ($status < 200 || $status >= 300 || ! is_string($token) || $token === '') {
            throw new CloudRunApiError("Google token exchange failed ({$status})", $status);
        }

        $ttl = is_numeric($body['expires_in'] ?? null) ? ((float) $body['expires_in']) * 1000.0 : 3_300_000.0;
        $this->tokenCache[$cacheKey] = ['token' => $token, 'expiresAt' => (microtime(true) * 1000.0) + $ttl];

        return $token;
    }

    /** @return list<array<string,mixed>> */
    private function listServices(string $parent): array
    {
        $out = [];
        $seen = [];
        $pageToken = '';
        do {
            $page = $this->apiCall('GET', "{$parent}/services", null, $pageToken !== '' ? ['pageToken' => $pageToken] : null);
            $services = is_array($page['services'] ?? null) ? $page['services'] : [];
            foreach ($services as $svc) {
                if (is_array($svc)) {
                    $out[] = $svc;
                }
            }
            $next = $page['nextPageToken'] ?? null;
            if ($next !== '' && $next !== null) {
                if (! is_string($next) || isset($seen[$next])) {
                    throw new CloudRunApiError('Cloud Run service pagination returned an invalid continuation', 502);
                }
                $seen[$next] = true;
                $pageToken = $next;
            } else {
                $pageToken = '';
            }
        } while ($pageToken !== '');

        return $out;
    }

    /**
     * @param  array<string,mixed>|null  $body
     * @param  array<string,string>|null  $params
     * @return array<string,mixed>|null
     */
    private function apiCall(string $method, string $path, ?array $body = null, ?array $params = null): ?array
    {
        $segments = explode('/', $path);
        foreach ($segments as $segment) {
            if ($segment === '.' || $segment === '..' || preg_match('/^[a-zA-Z0-9._-]+$/D', $segment) !== 1) {
                throw new RuntimeException('Invalid Cloud Run resource path');
            }
        }

        $baseUrl = is_string($this->config['apiBaseUrl'] ?? null) && $this->config['apiBaseUrl'] !== ''
            ? $this->config['apiBaseUrl']
            : self::CLOUD_RUN_API;
        $url = rtrim($baseUrl, '/').'/v2/'.$path;
        if ($params !== null && $params !== []) {
            $url .= '?'.http_build_query($params);
        }

        $options = [
            'headers' => [
                'authorization' => 'Bearer '.$this->accessToken(),
                'content-type' => 'application/json',
            ],
            'allow_redirects' => false,
            'http_errors' => false,
            'timeout' => 20,
        ];
        if ($body !== null) {
            $options['body'] = json_encode($body, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES);
        }

        $response = $this->http->request($method, $url, $options);
        $status = $response->getStatusCode();
        if ($status === 404) {
            return null;
        }

        $decoded = json_decode((string) $response->getBody(), true);
        $json = is_array($decoded) && ! array_is_list($decoded) ? $decoded : [];
        if ($status < 200 || $status >= 300) {
            $err = is_array($json['error'] ?? null) ? $json['error'] : [];
            $code = is_string($err['status'] ?? null) && preg_match('/^[A-Z_]{1,60}$/D', $err['status']) === 1
                ? $err['status']
                : null;
            throw new CloudRunApiError("Cloud Run {$method} failed ({$status})", $status, $code);
        }

        return $json;
    }

    private static function b64url(string $input): string
    {
        return rtrim(strtr(base64_encode($input), '+/', '-_'), '=');
    }

    private static function envString(string $key): ?string
    {
        $v = $_ENV[$key] ?? getenv($key);

        return is_string($v) && $v !== '' ? $v : null;
    }
}
