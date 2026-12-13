<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\ModelHosting;
use RuntimeException;
use stdClass;
use Throwable;

final class DockerModelHosting
{
    public const string MANAGED_LABEL = 'molecule-model-hosting';

    public const string CONTAINER_PREFIX = 'molecule-model-';

    /** @var array{accelerators:list<string>,regions:list<string>,scaleToZero:bool,idleTimeoutRange:array{0:int,1:int},platformAuth:bool,coldStartHint:string} */
    public const array CAPABILITIES = [
        'accelerators' => ['cpu', 'nvidia'],
        'regions' => ['local', 'us', 'eu'],
        'scaleToZero' => false,
        'idleTimeoutRange' => [0, 86400],
        'platformAuth' => false,
        'coldStartHint' => 'no cold start while running; image pull + model load on deploy',
    ];

    private const int DEFAULT_TIMEOUT_MS = 900_000;

    public readonly string $name;

    /** @var array{accelerators:list<string>,regions:list<string>,scaleToZero:bool,idleTimeoutRange:array{0:int,1:int},platformAuth:bool,coldStartHint:string} */
    public readonly array $capabilities;

    /** @var array<string,mixed> */
    private array $config;

    /** @var Closure(string, string, mixed=): array{status:int,body:string} */
    private Closure $transport;

    private ClientInterface $http;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], ?ClientInterface $http = null)
    {
        $this->name = 'docker';
        $this->capabilities = self::CAPABILITIES;
        $this->config = $config;
        $this->http = $http ?? new Client;
        if (isset($config['transport']) && is_callable($config['transport'])) {
            $this->transport = Closure::fromCallable($config['transport']);
        } else {
            $socketPath = is_string($config['socketPath'] ?? null) && $config['socketPath'] !== ''
                ? $config['socketPath']
                : (self::envString('DOCKER_SOCKET') ?? '/var/run/docker.sock');
            $apiVersion = is_string($config['apiVersion'] ?? null) && $config['apiVersion'] !== ''
                ? $config['apiVersion']
                : 'v1.47';
            $this->transport = self::socketTransport($socketPath, $apiVersion);
        }
    }

    /** @return Closure(string, string, mixed=): array{status:int,body:string} */
    public static function socketTransport(string $socketPath, string $apiVersion): Closure
    {
        return static function (string $method, string $path, mixed $body = null) use ($socketPath, $apiVersion): array {
            $client = new Client([
                'curl' => [CURLOPT_UNIX_SOCKET_PATH => $socketPath],
            ]);
            $options = [
                'headers' => ['host' => 'docker'],
                'http_errors' => false,
                'allow_redirects' => false,
            ];
            if ($body !== null) {
                $options['headers']['content-type'] = 'application/json';
                $options['body'] = json_encode($body, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES);
            }
            $response = $client->request($method, "http://docker/{$apiVersion}{$path}", $options);

            return [
                'status' => $response->getStatusCode(),
                'body' => (string) $response->getBody(),
            ];
        };
    }

    /** @return array{fromImage:string,tag:string} */
    public static function splitImage(string $image): array
    {
        if (str_contains($image, '@')) {
            return ['fromImage' => $image, 'tag' => ''];
        }
        $slash = strrpos($image, '/');
        $colon = strrpos($image, ':');
        if ($colon !== false && ($slash === false || $colon > $slash)) {
            return [
                'fromImage' => substr($image, 0, $colon),
                'tag' => substr($image, $colon + 1),
            ];
        }

        return ['fromImage' => $image, 'tag' => 'latest'];
    }

    /**
     * @param  array<string,mixed>  $spec
     * @return array<string,mixed>
     */
    public static function toCreateBody(array $spec, string $bindAddress, int $gpus): array
    {
        $portNum = (int) ($spec['port'] ?? 0);
        $portKey = "{$portNum}/tcp";

        $envMap = array_merge(
            is_array($spec['env'] ?? null) ? $spec['env'] : [],
            is_array($spec['secretEnv'] ?? null) ? $spec['secretEnv'] : [],
        );
        $env = [];
        foreach ($envMap as $k => $v) {
            $env[] = "{$k}={$v}";
        }

        $hostConfig = [
            'PortBindings' => [$portKey => [['HostIp' => $bindAddress, 'HostPort' => '']]],
            'RestartPolicy' => ['Name' => 'unless-stopped'],
        ];
        if (! empty($spec['cpu']) && is_numeric($spec['cpu'])) {
            $hostConfig['NanoCpus'] = (int) round(((float) $spec['cpu']) * 1e9);
        }
        if (! empty($spec['memoryMb']) && is_numeric($spec['memoryMb'])) {
            $hostConfig['Memory'] = (int) $spec['memoryMb'] * 1024 * 1024;
        }
        $accel = is_array($spec['accelerator'] ?? null) ? $spec['accelerator'] : [];
        if (($accel['kind'] ?? null) === 'gpu') {
            $hostConfig['DeviceRequests'] = [[
                'Driver' => 'nvidia',
                'Count' => $gpus,
                'Capabilities' => [['gpu']],
            ]];
        }

        $body = [
            'Image' => (string) ($spec['image'] ?? ''),
            'Env' => $env,
        ];
        if (is_array($spec['command'] ?? null) && $spec['command'] !== []) {
            $body['Cmd'] = array_values(array_map(static fn (mixed $c): string => (string) $c, $spec['command']));
        }
        $body['ExposedPorts'] = [$portKey => new stdClass];
        $body['Labels'] = [
            'managed-by' => self::MANAGED_LABEL,
            'molecule.model-hosting.name' => (string) ($spec['name'] ?? ''),
            'molecule.model-hosting.health-path' => (string) ($spec['healthPath'] ?? ''),
            'molecule.model-hosting.port' => (string) $portNum,
        ];
        $body['HostConfig'] = $hostConfig;

        return $body;
    }

    /**
     * @param  array<string,mixed>  $spec
     * @param  array<string,mixed>  $opts
     * @return array<string,mixed>
     */
    public function deploy(array $spec, array $opts = []): array
    {
        ModelHosting::assertDeployable($spec, $this->capabilities, $this->name);
        $name = self::CONTAINER_PREFIX.(string) ($spec['name'] ?? '');
        $image = (string) ($spec['image'] ?? '');
        ['fromImage' => $fromImage, 'tag' => $tag] = self::splitImage($image);

        if (is_callable($opts['log'] ?? null)) {
            ($opts['log'])("docker: pulling {$image}");
        }
        $pullPath = '/images/create?fromImage='.rawurlencode($fromImage).($tag !== '' ? '&tag='.rawurlencode($tag) : '');
        $pulled = $this->dockerCall('POST', $pullPath, null, true);
        $pullText = is_string($pulled) ? $pulled : '';
        foreach (explode("\n", $pullText) as $line) {
            $decoded = json_decode($line, true);
            if (is_array($decoded) && is_string($decoded['error'] ?? null) && $decoded['error'] !== '') {
                throw new DockerApiError("Docker pull of {$image} failed: {$decoded['error']}", 500);
            }
        }

        $this->dockerCall('DELETE', "/containers/{$name}?force=true");

        $gpusCfg = $this->config['gpus'] ?? 1;
        $gpus = $gpusCfg === 'all' ? -1 : (is_int($gpusCfg) ? $gpusCfg : 1);
        $bindAddress = is_string($this->config['bindAddress'] ?? null) && $this->config['bindAddress'] !== ''
            ? $this->config['bindAddress']
            : '127.0.0.1';

        $this->dockerCall(
            'POST',
            '/containers/create?name='.rawurlencode($name),
            self::toCreateBody($spec, $bindAddress, $gpus),
        );
        $this->dockerCall('POST', "/containers/{$name}/start");
        if (is_callable($opts['log'] ?? null)) {
            ($opts['log'])("docker: started {$name}");
        }

        $timeoutMs = is_numeric($opts['timeoutMs'] ?? null) ? (int) $opts['timeoutMs'] : self::DEFAULT_TIMEOUT_MS;
        $deadline = (microtime(true) * 1000.0) + $timeoutMs;
        $interval = max(0, is_numeric($this->config['pollIntervalMs'] ?? null) ? (int) $this->config['pollIntervalMs'] : 2000);
        $healthPath = (string) ($spec['healthPath'] ?? '/health');

        for (; ;) {
            $c = $this->dockerCall('GET', "/containers/{$name}/json");
            $ep = is_array($c) ? $this->toEndpoint($c, $spec) : null;
            if ($ep === null || $ep['status'] === 'failed') {
                return $ep ?? array_merge($this->toEndpoint(['Id' => $name, 'Name' => $name], $spec), [
                    'status' => 'failed',
                    'error' => 'container vanished',
                ]);
            }
            if (is_string($ep['url']) && $ep['url'] !== '') {
                try {
                    $res = $this->http->request('GET', $ep['url'].$healthPath, ['http_errors' => false]);
                    if ($res->getStatusCode() >= 200 && $res->getStatusCode() < 300) {
                        return $ep;
                    }
                } catch (Throwable) {
                    // Not listening yet.
                }
            }
            if ((microtime(true) * 1000.0) >= $deadline) {
                return array_merge($ep, ['status' => 'failed', 'error' => 'not healthy before the timeout']);
            }
            if ($interval > 0) {
                usleep($interval * 1000);
            }
        }
    }

    /** @return array<string,mixed>|null */
    public function get(string $id): ?array
    {
        $c = $this->dockerCall('GET', "/containers/{$id}/json");

        return is_array($c) ? $this->toEndpoint($c) : null;
    }

    /** @return list<array<string,mixed>> */
    public function list(): array
    {
        $filters = rawurlencode(json_encode(['label' => ['managed-by='.self::MANAGED_LABEL]], JSON_THROW_ON_ERROR));
        $rows = $this->dockerCall('GET', "/containers/json?all=true&filters={$filters}");
        if (! is_array($rows)) {
            return [];
        }
        $out = [];
        foreach ($rows as $row) {
            if (! is_array($row)) {
                continue;
            }
            $names = is_array($row['Names'] ?? null) ? $row['Names'] : [];
            $first = is_string($names[0] ?? null) ? ltrim($names[0], '/') : '';
            if ($first !== '') {
                $ep = $this->get($first);
                if ($ep !== null) {
                    $out[] = $ep;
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
        $minInstances = is_numeric($scaling['minInstances'] ?? null) ? (int) $scaling['minInstances'] : 0;
        $action = $minInstances > 0 ? 'start' : 'stop';
        $this->dockerCall('POST', "/containers/{$id}/{$action}");
        $ep = $this->get($id);
        if ($ep === null) {
            throw new RuntimeException("model-hosting (docker): no endpoint {$id}");
        }

        return $ep;
    }

    public function remove(string $id): void
    {
        $this->dockerCall('DELETE', "/containers/{$id}?force=true");
    }

    /** @return array<string,string> */
    public function authHeaders(string $id): array
    {
        return [];
    }

    private function host(): string
    {
        if (is_string($this->config['publicHost'] ?? null) && $this->config['publicHost'] !== '') {
            return $this->config['publicHost'];
        }

        return self::envString('MODEL_HOST_PUBLIC_HOST') ?? 'localhost';
    }

    /**
     * @param  array<string,mixed>  $c
     * @param  array<string,mixed>|null  $spec
     * @return array<string,mixed>
     */
    private function toEndpoint(array $c, ?array $spec = null): array
    {
        $config = is_array($c['Config'] ?? null) ? $c['Config'] : [];
        $labels = is_array($config['Labels'] ?? null) ? $config['Labels'] : [];
        $port = $spec !== null && isset($spec['port'])
            ? (int) $spec['port']
            : (int) ($labels['molecule.model-hosting.port'] ?? 0);

        $net = is_array($c['NetworkSettings'] ?? null) ? $c['NetworkSettings'] : [];
        $ports = is_array($net['Ports'] ?? null) ? $net['Ports'] : [];
        $bindings = is_array($ports["{$port}/tcp"] ?? null) ? $ports["{$port}/tcp"] : [];
        $hostPort = '';
        foreach ($bindings as $binding) {
            if (is_array($binding) && is_string($binding['HostPort'] ?? null) && $binding['HostPort'] !== '') {
                $hostPort = $binding['HostPort'];
                break;
            }
        }

        $state = is_array($c['State'] ?? null) ? $c['State'] : [];
        $s = is_string($state['Status'] ?? null) ? $state['Status'] : '';
        $stateError = is_string($state['Error'] ?? null) ? $state['Error'] : '';
        $status = match (true) {
            $s === 'running' => 'ready',
            $s === 'exited' && $stateError === '' => 'scaled-to-zero',
            $s === 'created' || $s === 'restarting' => 'deploying',
            default => 'failed',
        };

        $hostConfig = is_array($c['HostConfig'] ?? null) ? $c['HostConfig'] : [];
        $deviceRequests = is_array($hostConfig['DeviceRequests'] ?? null) ? $hostConfig['DeviceRequests'] : [];
        $gpu = count($deviceRequests) > 0;

        $rawName = is_string($c['Name'] ?? null) ? ltrim($c['Name'], '/') : '';
        $id = $rawName !== '' ? $rawName : (string) ($c['Id'] ?? '');

        $out = [
            'id' => $id,
            'name' => is_string($labels['molecule.model-hosting.name'] ?? null)
                ? $labels['molecule.model-hosting.name']
                : (is_string($spec['name'] ?? null) ? $spec['name'] : ''),
            'provider' => 'docker',
            'url' => $hostPort !== '' ? 'http://'.$this->host().':'.$hostPort : '',
            'status' => $status,
            'region' => is_string($spec['region'] ?? null) ? $spec['region'] : 'local',
            'accelerator' => is_array($spec['accelerator'] ?? null)
                ? $spec['accelerator']
                : ($gpu ? ['kind' => 'gpu', 'minVramGb' => 1] : ['kind' => 'cpu']),
            'scaling' => is_array($spec['scaling'] ?? null)
                ? $spec['scaling']
                : [
                    'minInstances' => $status === 'ready' ? 1 : 0,
                    'maxInstances' => 1,
                    'idleTimeoutSeconds' => 0,
                ],
        ];
        if (is_string($c['Created'] ?? null) && $c['Created'] !== '') {
            $out['createdAt'] = $c['Created'];
        }
        if ($status === 'failed' && $stateError !== '') {
            $out['error'] = $stateError;
        }

        return $out;
    }

    private function dockerCall(string $method, string $path, mixed $body = null, bool $asText = false): mixed
    {
        $res = ($this->transport)($method, $path, $body);
        $status = $res['status'];
        $rawBody = $res['body'];
        if ($status === 404) {
            return null;
        }
        if ($status >= 400) {
            $message = substr($rawBody, 0, 300);
            $decoded = json_decode($rawBody, true);
            if (is_array($decoded) && is_string($decoded['message'] ?? null)) {
                $message = $decoded['message'];
            }
            throw new DockerApiError("Docker {$method} {$path} failed ({$status}): {$message}", $status);
        }
        if ($rawBody === '') {
            return null;
        }
        if ($asText) {
            return $rawBody;
        }
        try {
            return json_decode($rawBody, true, 512, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            return $rawBody;
        }
    }

    private static function envString(string $key): ?string
    {
        $v = $_ENV[$key] ?? getenv($key);

        return is_string($v) && $v !== '' ? $v : null;
    }
}
