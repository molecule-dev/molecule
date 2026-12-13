<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use RuntimeException;
use stdClass;
use Throwable;

final class DockerCodeSandbox
{
    public const string DEFAULT_IMAGE = 'node:22-slim';

    public const string LABEL_PREFIX = 'molecule-sandbox';

    public const string DEFAULT_SANDBOX_NETWORK = 'molecule-sandbox';

    public const int DEFAULT_DOCKER_TCP_PORT = 2375;

    public const string DEFAULT_TEMPLATE_REPOSITORY = 'molecule-sandbox-template';

    public const int DEFAULT_PIDS_LIMIT = 512;

    /** @var list<int> */
    public const array DEFAULT_PUBLISH_PORTS = [4000, 5173];

    private const string NEVER_STARTED = '0001-01-01T00:00:00Z';

    private const string VALID_TEMPLATE_ID = '/^[A-Za-z0-9_][A-Za-z0-9._-]{0,110}$/';

    private const string CONTAINER_ID_SHAPE = '/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/';

    private const int EXIT_BLOCKED = 0;

    private const int EXIT_OPEN = 9;

    private const int EXIT_LISTENER_ACCEPTED = 10;

    private const int EXIT_LISTENER_IDLE = 11;

    private const string LISTENER_READY_MARKER = 'MOL_LISTENER_READY';

    private const string PROBE_NAME_PREFIX = 'mol-egress-probe-';

    private const string REMEDIATION = 'Apply the host default-deny for the sandbox subnet (scripts/provision-egress-firewall.sh), then re-check.';

    public readonly string $name;

    /** @var array{longLived: bool, routable: bool} */
    public readonly array $hostingCapabilities;

    /** @var array{socketPath?: string, host?: string, port?: int} */
    private array $endpoint;

    private bool $endpointFromDockerHostEnv;

    private bool $endpointSafetyChecked = false;

    private bool $plainTcpOverrideWarned = false;

    private bool $publicBindOverrideWarned = false;

    private bool $networkEnsured = false;

    public bool $checkpointsSupported = true;

    private string $baseImage;

    private string $labelPrefix;

    private string $previewUrlTemplate;

    private float|int $defaultCpu;

    private int $defaultMemoryMB;

    private ?string $configNetwork;

    private ?string $configPublishHostIp;

    private ?string $configTemplateRepository;

    private ?string $configTemplateRegistry;

    private ?string $configTemplateRegistryAuth;

    private ClientInterface $http;

    private ?Bonds $bonds;

    /** @var (Closure(string): array{bsize: int, bavail: int, ffree: int})|null */
    private ?Closure $statfsHook;

    /** @var (Closure(): ?int)|null */
    private ?Closure $availableMemoryHook;

    /** @var (Closure(int): void)|null */
    private ?Closure $sleepHook;

    /**
     * @param  array{
     *   socketPath?: string,
     *   host?: string,
     *   port?: int,
     *   baseImage?: string,
     *   defaultCpu?: float|int,
     *   defaultMemoryMB?: int,
     *   network?: string,
     *   previewUrlTemplate?: string,
     *   labelPrefix?: string,
     *   publishHostIp?: string,
     *   templateRepository?: string,
     *   templateRegistry?: string,
     *   templateRegistryAuth?: string,
     *   statfs?: Closure(string): array{bsize: int, bavail: int, ffree: int},
     *   availableMemoryBytes?: Closure(): ?int,
     *   sleep?: Closure(int): void
     * }  $config
     */
    public function __construct(array $config = [], ?ClientInterface $http = null, ?Bonds $bonds = null)
    {
        $this->name = 'docker';
        $this->hostingCapabilities = ['longLived' => true, 'routable' => true];

        $resolved = self::resolveDockerEndpoint($config);
        $this->endpoint = $resolved['endpoint'];
        $this->endpointFromDockerHostEnv = $resolved['fromDockerHostEnv'];
        $this->baseImage = $config['baseImage'] ?? self::DEFAULT_IMAGE;
        $this->labelPrefix = $config['labelPrefix'] ?? self::LABEL_PREFIX;
        $this->previewUrlTemplate = $config['previewUrlTemplate'] ?? 'http://localhost:{port}';
        $this->defaultCpu = $config['defaultCpu'] ?? 1;
        $this->defaultMemoryMB = $config['defaultMemoryMB'] ?? 1024;
        $this->configNetwork = $config['network'] ?? null;
        $this->configPublishHostIp = $config['publishHostIp'] ?? null;
        $this->configTemplateRepository = $config['templateRepository'] ?? null;
        $this->configTemplateRegistry = $config['templateRegistry'] ?? null;
        $this->configTemplateRegistryAuth = $config['templateRegistryAuth'] ?? null;
        $this->statfsHook = $config['statfs'] ?? null;
        $this->availableMemoryHook = $config['availableMemoryBytes'] ?? null;
        $this->sleepHook = $config['sleep'] ?? null;
        $this->bonds = $bonds;

        if ($http !== null) {
            $this->http = $http;
        } else {
            $baseUri = isset($this->endpoint['host'], $this->endpoint['port'])
                ? sprintf('http://%s:%d', $this->endpoint['host'], $this->endpoint['port'])
                : 'http://localhost';
            $clientConfig = [
                'base_uri' => $baseUri,
                'http_errors' => false,
            ];
            if (isset($this->endpoint['socketPath']) && defined('CURLOPT_UNIX_SOCKET_PATH')) {
                $clientConfig['curl'] = [
                    CURLOPT_UNIX_SOCKET_PATH => $this->endpoint['socketPath'],
                ];
            }
            $this->http = new Client($clientConfig);
        }
    }

    /**
     * @param  array<string, mixed>  $config
     * @return array{endpoint: array{socketPath?: string, host?: string, port?: int}, fromDockerHostEnv: bool}
     */
    public static function resolveDockerEndpoint(array $config): array
    {
        if (array_key_exists('host', $config) || array_key_exists('port', $config)) {
            $host = isset($config['host']) && is_string($config['host']) ? $config['host'] : '127.0.0.1';
            $port = isset($config['port']) && is_int($config['port']) ? $config['port'] : self::DEFAULT_DOCKER_TCP_PORT;

            return [
                'endpoint' => ['host' => $host, 'port' => $port],
                'fromDockerHostEnv' => false,
            ];
        }
        if (isset($config['socketPath']) && is_string($config['socketPath'])) {
            return [
                'endpoint' => ['socketPath' => $config['socketPath']],
                'fromDockerHostEnv' => false,
            ];
        }
        $dockerHost = getenv('DOCKER_HOST');
        $fromEnv = is_string($dockerHost) ? self::parseDockerHost($dockerHost) : null;
        if ($fromEnv !== null) {
            return [
                'endpoint' => $fromEnv,
                'fromDockerHostEnv' => true,
            ];
        }
        $socketEnv = getenv('DOCKER_SOCKET_PATH');

        return [
            'endpoint' => ['socketPath' => is_string($socketEnv) && $socketEnv !== '' ? $socketEnv : '/var/run/docker.sock'],
            'fromDockerHostEnv' => false,
        ];
    }

    /**
     * @return array{socketPath?: string, host?: string, port?: int}|null
     */
    public static function parseDockerHost(?string $value): ?array
    {
        $raw = $value !== null ? trim($value) : '';
        if ($raw === '') {
            return null;
        }
        if (str_starts_with($raw, 'unix://')) {
            $sock = substr($raw, strlen('unix://'));

            return ['socketPath' => $sock !== '' ? $sock : '/var/run/docker.sock'];
        }
        if (preg_match('/^(?:tcp|http):\/\/([^\/:]+)(?::(\d+))?/', $raw, $m) === 1) {
            return [
                'host' => $m[1],
                'port' => isset($m[2]) ? (int) $m[2] : self::DEFAULT_DOCKER_TCP_PORT,
            ];
        }

        return null;
    }

    /**
     * @param  list<int>|null  $ports
     * @return list<int>
     */
    public static function resolvePublishPorts(?array $ports = null): array
    {
        if ($ports === null || $ports === []) {
            return self::DEFAULT_PUBLISH_PORTS;
        }
        $seen = [];
        $out = [];
        foreach ($ports as $port) {
            if ($port < 1 || $port > 65535) {
                throw new RuntimeException(sprintf('Invalid publish port %s: must be an integer in 1-65535', (string) $port));
            }
            if (! isset($seen[$port])) {
                $seen[$port] = true;
                $out[] = $port;
            }
        }

        return $out;
    }

    /**
     * @template T
     *
     * @param  callable(): T  $op
     * @param  array{
     *   label: string,
     *   attempts?: int,
     *   onRetry?: (callable(): (T|null))|null,
     *   delayMs?: (callable(int): int)|null,
     *   sleep?: (callable(int): void)|null,
     *   log?: (callable(string, array<string, mixed>): void)|null
     * }  $opts
     * @return T
     */
    public static function withTransientRetry(callable $op, array $opts): mixed
    {
        $attempts = $opts['attempts'] ?? 3;
        $backoff = $opts['delayMs'] ?? static fn (int $n): int => 400 * $n;
        $sleep = $opts['sleep'] ?? static function (int $ms): void {
            if ($ms > 0) {
                usleep($ms * 1000);
            }
        };
        $lastError = null;

        for ($attempt = 1; $attempt <= $attempts; $attempt++) {
            try {
                return $op();
            } catch (Throwable $error) {
                $lastError = $error;
                $message = $error->getMessage();
                $transient = preg_match('/Docker API timeout|ECONNRESET|EPIPE|socket hang ?up|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT/i', $message) === 1;
                if (! $transient || $attempt === $attempts) {
                    break;
                }
                if (isset($opts['onRetry'])) {
                    try {
                        $adopted = ($opts['onRetry'])();
                        if ($adopted !== null) {
                            return $adopted;
                        }
                    } catch (Throwable) {
                        // Fall through to retry.
                    }
                }
                if (isset($opts['log'])) {
                    ($opts['log'])(
                        sprintf('Docker API transient failure on %s (attempt %d/%d) — retrying', $opts['label'], $attempt, $attempts),
                        ['error' => $message],
                    );
                }
                $sleep($backoff($attempt));
            }
        }

        throw $lastError ?? new RuntimeException(sprintf('Docker API failure on %s', $opts['label']));
    }

    public static function assertTemplateId(string $templateId): void
    {
        if (preg_match(self::VALID_TEMPLATE_ID, $templateId) !== 1) {
            throw new RuntimeException(
                sprintf(
                    'Invalid template id %s: must match %s so it can be used verbatim as a Docker tag. Ids are rejected rather than sanitized, because sanitizing would let two distinct ids collide onto one template.',
                    json_encode(substr($templateId, 0, 32), JSON_THROW_ON_ERROR),
                    self::VALID_TEMPLATE_ID,
                ),
            );
        }
    }

    public static function assertNoStreamError(mixed $response, string $operation): void
    {
        if (! is_string($response)) {
            return;
        }
        foreach (explode("\n", $response) as $line) {
            $trimmed = trim($line);
            if (! str_starts_with($trimmed, '{')) {
                continue;
            }
            $parsed = json_decode($trimmed, true);
            if (! is_array($parsed)) {
                continue;
            }
            $detail = is_array($parsed['errorDetail'] ?? null) ? ($parsed['errorDetail']['message'] ?? null) : null;
            $message = $detail ?? ($parsed['error'] ?? null);
            if ($message !== null && $message !== '') {
                throw new RuntimeException(sprintf('Docker %s failed: %s', $operation, is_scalar($message) ? (string) $message : json_encode($message)));
            }
        }
    }

    public static function checkpointName(string $containerId): string
    {
        return 'mol-hibernate-'.substr($containerId, 0, 12);
    }

    public static function shellQuote(string $s): string
    {
        return "'".str_replace("'", "'\\''", $s)."'";
    }

    /**
     * @return array{stdout: string, stderr: string}
     */
    public static function decodeDockerMuxStream(string $raw): array
    {
        $stdout = '';
        $stderr = '';
        $len = strlen($raw);
        $offset = 0;
        while ($offset + 8 <= $len) {
            $streamType = ord($raw[$offset]);
            $unpacked = unpack('Nsize', substr($raw, $offset + 4, 4));
            if ($unpacked === false) {
                break;
            }
            $frameSize = (int) $unpacked['size'];
            $offset += 8;
            $end = min($offset + $frameSize, $len);
            $payload = substr($raw, $offset, $end - $offset);
            if ($streamType === 2) {
                $stderr .= $payload;
            } else {
                $stdout .= $payload;
            }
            $offset = $end;
        }

        return ['stdout' => $stdout, 'stderr' => $stderr];
    }

    /**
     * @return list<array{name: string, type: 'directory'|'file', size?: int, symlinkTarget?: string}>
     */
    public static function parseLsOutput(string $stdout): array
    {
        $entries = [];
        $lines = explode("\n", trim($stdout));
        foreach ($lines as $line) {
            if ($line === '' || preg_match('/^total\s/', $line) === 1) {
                continue;
            }
            $parts = preg_split('/\s+/', $line);
            if ($parts === false || count($parts) < 7) {
                continue;
            }
            $rawName = implode(' ', array_slice($parts, 6));
            if ($rawName === '.' || $rawName === '..') {
                continue;
            }
            $isDir = str_starts_with($line, 'd');
            $isSymlink = str_starts_with($line, 'l');
            $arrowIdx = strpos($rawName, ' -> ');
            $name = ($isSymlink && $arrowIdx !== false) ? substr($rawName, 0, $arrowIdx) : $rawName;
            if ($name === '.' || $name === '..') {
                continue;
            }
            $symlinkTarget = ($isSymlink && $arrowIdx !== false) ? substr($rawName, $arrowIdx + 4) : null;
            $entry = [
                'name' => $name,
                'type' => $isDir ? 'directory' : 'file',
            ];
            if (! $isDir) {
                $entry['size'] = (int) $parts[4];
            }
            if ($symlinkTarget !== null && $symlinkTarget !== '') {
                $entry['symlinkTarget'] = $symlinkTarget;
            }
            $entries[] = $entry;
        }

        return $entries;
    }

    /**
     * @param  list<array{host: string, port: int}>  $targets
     */
    public static function buildProbeScript(array $targets, int $timeoutMs): string
    {
        $json = json_encode($targets, JSON_THROW_ON_ERROR);

        return "const net=require('net');const ts={$json};let open=0,left=ts.length;"
            .'const done=()=>{if(--left===0)process.exit(open>0?'.self::EXIT_OPEN.':'.self::EXIT_BLOCKED.')};'
            .'for(const t of ts){const s=net.connect({host:t.host,port:t.port});'
            ."s.setTimeout({$timeoutMs});"
            ."s.on('connect',()=>{open++;s.destroy();done()});"
            ."s.on('timeout',()=>{s.destroy();done()});"
            ."s.on('error',()=>done())}";
    }

    public static function buildListenerScript(int $port, int $timeoutMs): string
    {
        return "const net=require('net');"
            .'let settled=false;'
            .'const exit=(c)=>{if(settled)return;settled=true;process.exit(c);};'
            .'const s=net.createServer((c)=>{c.destroy();exit('.self::EXIT_LISTENER_ACCEPTED.');});'
            ."s.on('error',()=>exit(40));"
            ."s.listen({$port},'0.0.0.0',()=>{console.log('".self::LISTENER_READY_MARKER."');});"
            .'setTimeout(()=>exit('.self::EXIT_LISTENER_IDLE."),{$timeoutMs});";
    }

    /**
     * @param  array{
     *   projectId: string,
     *   image?: string,
     *   templateId?: string,
     *   env?: array<string, string>,
     *   labels?: array<string, string>,
     *   volumeName?: string,
     *   publishPorts?: list<int>,
     *   restartPolicy?: string,
     *   command?: list<string>,
     *   resources?: array{cpu?: float|int, memoryMB?: int, diskMB?: int, pidsLimit?: int}
     * }  $config
     */
    public function create(array $config): DockerSandbox
    {
        $this->ensureSandboxNetwork();
        $resources = $config['resources'] ?? [];
        $cpu = $resources['cpu'] ?? $this->defaultCpu;
        $memoryMB = $resources['memoryMB'] ?? $this->defaultMemoryMB;
        $image = $config['image'] ?? $this->baseImage;

        if (isset($config['templateId']) && $config['templateId'] !== '') {
            $template = $this->getTemplate($config['templateId']);
            if ($template === null) {
                throw new RuntimeException(
                    sprintf(
                        'Cannot create a sandbox from template "%s": it does not exist. Commit it first, or fetch it from the shared template store.',
                        $config['templateId'],
                    ),
                );
            }
            $image = $template['ref'];
        }

        $publishPorts = self::resolvePublishPorts($config['publishPorts'] ?? null);
        $publishHostIp = $this->resolvePublishHostIp();

        $env = [];
        foreach (($config['env'] ?? []) as $k => $v) {
            $env[] = "{$k}={$v}";
        }

        $labels = [
            "{$this->labelPrefix}.projectId" => $config['projectId'],
            "{$this->labelPrefix}.managed" => 'true',
        ];
        foreach (($config['labels'] ?? []) as $k => $v) {
            if ($k === "{$this->labelPrefix}.projectId" || $k === "{$this->labelPrefix}.managed") {
                continue;
            }
            $labels[$k] = (string) $v;
        }

        $portBindings = [];
        $exposedPorts = [];
        foreach ($publishPorts as $port) {
            $key = "{$port}/tcp";
            $portBindings[$key] = [['HostIp' => $publishHostIp, 'HostPort' => '']];
            $exposedPorts[$key] = new stdClass;
        }

        $memoryBytes = $memoryMB * 1024 * 1024;
        $hostConfig = [
            'NanoCPUs' => (int) round($cpu * 1_000_000_000),
            'Memory' => $memoryBytes,
            'MemorySwap' => $memoryBytes * 2,
            'Init' => true,
            'PidsLimit' => $resources['pidsLimit'] ?? self::DEFAULT_PIDS_LIMIT,
            'SecurityOpt' => ['no-new-privileges'],
            'CapDrop' => ['ALL'],
            'CapAdd' => ['CHOWN', 'SETGID', 'SETUID'],
            'PortBindings' => $portBindings,
            'Tmpfs' => ['/tmp' => 'rw,noexec,nosuid,size=256m'],
            'ReadonlyPaths' => [
                '/proc/asound',
                '/proc/bus',
                '/proc/fs',
                '/proc/irq',
                '/proc/sys',
                '/proc/sysrq-trigger',
            ],
            'MaskedPaths' => [
                '/proc/kcore',
                '/proc/keys',
                '/proc/latency_stats',
                '/proc/sched_debug',
                '/proc/timer_list',
                '/proc/timer_stats',
                '/proc/self/environ',
                '/proc/1/environ',
            ],
            'NetworkMode' => $this->resolveNetwork(),
            'ExtraHosts' => ['host.docker.internal:host-gateway'],
        ];

        $volumeName = $config['volumeName'] ?? null;
        if ($volumeName !== null && $volumeName !== '') {
            $labels["{$this->labelPrefix}.volumeName"] = $volumeName;
            $hostConfig['Binds'] = ["{$volumeName}:/workspace"];
        }

        if (isset($config['restartPolicy']) && $config['restartPolicy'] !== '' && $config['restartPolicy'] !== 'no') {
            $hostConfig['RestartPolicy'] = ['Name' => $config['restartPolicy']];
        }

        $body = [
            'Image' => $image,
            'Env' => $env,
            'Labels' => $labels,
            'HostConfig' => $hostConfig,
            'ExposedPorts' => $exposedPorts,
        ];

        if (isset($config['command']) && $config['command'] !== []) {
            $body['Cmd'] = $config['command'];
        }

        $createRes = self::withTransientRetry(
            fn (): mixed => $this->dockerApi('/containers/create', 'POST', $body, 120_000),
            [
                'label' => 'containers/create',
                'sleep' => $this->sleepHook,
                'log' => function (string $msg, array $meta): void {
                    $this->log('warning', $msg, $meta);
                },
                'onRetry' => ($volumeName !== null && $volumeName !== '')
                    ? function () use ($volumeName): ?array {
                        $id = $this->findContainerIdByLabel("{$this->labelPrefix}.volumeName", $volumeName);

                        return $id !== null ? ['Id' => $id] : null;
                    }
                    : null,
            ],
        );

        if (! is_array($createRes) || ! isset($createRes['Id']) || ! is_string($createRes['Id'])) {
            throw new RuntimeException('Docker container creation returned no container Id');
        }

        return $this->buildSandbox($createRes['Id'], 'stopped');
    }

    public function get(string $id): ?DockerSandbox
    {
        try {
            $this->assertContainerId($id);
        } catch (Throwable $error) {
            $this->log('debug', 'Cannot get sandbox container with an invalid id', ['id' => $id, 'error' => $error->getMessage()]);

            return null;
        }

        try {
            $info = $this->dockerApi("/containers/{$id}/json");
            if (! is_array($info) || ! isset($info['Id']) || ! is_string($info['Id']) || $info['Id'] === '') {
                throw new RuntimeException("Invalid Docker inspect response for sandbox {$id}");
            }
            $state = is_array($info['State'] ?? null) ? $info['State'] : [];
            $status = ($state['Running'] ?? false) === true ? 'running' : 'stopped';

            return $this->buildSandbox($info['Id'], $status);
        } catch (Throwable $error) {
            if ($error->getCode() === 404) {
                return null;
            }
            throw $error;
        }
    }

    /**
     * @return array{exportFiles: Closure(string): string}|null
     */
    public function readOnly(string $id): ?array
    {
        $desc = $this->describe($id);
        if ($desc === null || $desc['status'] !== 'running') {
            return null;
        }

        return [
            'exportFiles' => function (string $path) use ($id): string {
                $current = $this->describe($id);
                if ($current === null || $current['status'] !== 'running') {
                    throw new RuntimeException('Passive sandbox files unavailable');
                }

                return $this->exportContainerFiles($id, $path);
            },
        ];
    }

    /**
     * @return list<DockerSandbox>
     */
    public function list(string $userId = ''): array
    {
        unset($userId);
        $filters = json_encode(['label' => ["{$this->labelPrefix}.managed=true"]], JSON_THROW_ON_ERROR);
        $containers = $this->dockerApi('/containers/json?all=true&filters='.rawurlencode($filters));
        if (! is_array($containers)) {
            return [];
        }
        $out = [];
        foreach ($containers as $c) {
            if (! is_array($c) || ! isset($c['Id']) || ! is_string($c['Id'])) {
                continue;
            }
            $status = ($c['State'] ?? null) === 'running' ? 'running' : 'stopped';
            $out[] = $this->buildSandbox($c['Id'], $status);
        }

        return $out;
    }

    public function destroy(string $id): void
    {
        $this->assertContainerId($id);
        $volumeName = null;
        try {
            $info = $this->dockerApi("/containers/{$id}/json");
            if (is_array($info) && is_array($info['Config'] ?? null) && is_array($info['Config']['Labels'] ?? null)) {
                $v = $info['Config']['Labels']["{$this->labelPrefix}.volumeName"] ?? null;
                if (is_string($v) && $v !== '') {
                    $volumeName = $v;
                }
            }
        } catch (Throwable) {
            // Best effort.
        }

        try {
            $this->dockerApi("/containers/{$id}?force=true", 'DELETE');
        } catch (Throwable $error) {
            $this->log('debug', 'Failed to destroy sandbox container (may already be removed)', ['id' => $id, 'error' => $error->getMessage()]);
        }

        if ($volumeName !== null) {
            try {
                $this->dockerApi("/volumes/{$volumeName}", 'DELETE');
                $this->log('debug', 'Removed sandbox volume', ['volumeName' => $volumeName]);
            } catch (Throwable $error) {
                $this->log('debug', 'Failed to remove sandbox volume (may already be removed)', ['volumeName' => $volumeName, 'error' => $error->getMessage()]);
            }
        }
    }

    public function createVolume(string $name): void
    {
        try {
            $this->dockerApi('/volumes/create', 'POST', ['Name' => $name]);
        } catch (Throwable $error) {
            if ($error->getCode() === 409 || str_contains($error->getMessage(), '409')) {
                return;
            }
            throw $error;
        }
    }

    public function removeVolume(string $name): void
    {
        try {
            $this->dockerApi("/volumes/{$name}", 'DELETE');
        } catch (Throwable $error) {
            $this->log('debug', 'Failed to remove volume', ['name' => $name, 'error' => $error->getMessage()]);
        }
    }

    public function volumeExists(string $name): bool
    {
        try {
            $this->dockerApi("/volumes/{$name}");

            return true;
        } catch (Throwable) {
            return false;
        }
    }

    /**
     * @param  array{namePrefix?: string, attached?: bool}  $options
     * @return list<array{name: string, attached: bool, createdAt: ?string, sizeBytes: ?int}>
     */
    public function listVolumes(array $options = []): array
    {
        $listed = $this->dockerApi('/volumes');
        $rawVolumes = is_array($listed) && is_array($listed['Volumes'] ?? null) ? $listed['Volumes'] : [];

        $unattached = null;
        try {
            $filters = json_encode(['dangling' => ['true']], JSON_THROW_ON_ERROR);
            $dangling = $this->dockerApi('/volumes?filters='.rawurlencode($filters));
            $unattached = [];
            if (is_array($dangling) && is_array($dangling['Volumes'] ?? null)) {
                foreach ($dangling['Volumes'] as $vol) {
                    if (is_array($vol) && isset($vol['Name']) && is_string($vol['Name'])) {
                        $unattached[$vol['Name']] = true;
                    }
                }
            }
        } catch (Throwable $error) {
            $this->log(
                'warning',
                'Could not determine volume attachment — reporting every volume as attached so nothing is reclaimed on a guess',
                ['error' => $error->getMessage()],
            );
        }

        $volumes = [];
        foreach ($rawVolumes as $vol) {
            if (! is_array($vol) || ! isset($vol['Name']) || ! is_string($vol['Name'])) {
                continue;
            }
            $name = $vol['Name'];
            if (isset($options['namePrefix']) && ! str_starts_with($name, $options['namePrefix'])) {
                continue;
            }
            $attached = $unattached === null ? true : ! isset($unattached[$name]);
            if (array_key_exists('attached', $options) && $options['attached'] !== $attached) {
                continue;
            }
            $usage = is_array($vol['UsageData'] ?? null) ? $vol['UsageData'] : [];
            $size = $usage['Size'] ?? null;
            $volumes[] = [
                'name' => $name,
                'attached' => $attached,
                'createdAt' => is_string($vol['CreatedAt'] ?? null) ? $vol['CreatedAt'] : null,
                'sizeBytes' => is_int($size) && $size >= 0 ? $size : null,
            ];
        }

        return $volumes;
    }

    /**
     * @return array{
     *   id: string,
     *   projectId: ?string,
     *   status: 'running'|'stopped',
     *   labels: array<string, string>,
     *   createdAt: ?string,
     *   startedAt: ?string,
     *   templateRef: ?string,
     *   volumeName: ?string,
     *   ports: list<array{sandboxPort: int, host: string, port: int}>
     * }|null
     */
    public function describe(string $id): ?array
    {
        try {
            $info = $this->dockerApi("/containers/{$id}/json");
            if (! is_array($info) || ! isset($info['Id']) || ! is_string($info['Id'])) {
                throw new RuntimeException("Invalid Docker inspect response for sandbox {$id}");
            }

            return $this->toDescriptor($info);
        } catch (Throwable $error) {
            if ($error->getCode() === 404 || ($error->getCode() === 0 && preg_match('/^Docker API(?: GET [^\s:]+)?: 404\b/', $error->getMessage()) === 1)) {
                return null;
            }
            throw $error;
        }
    }

    /**
     * @param  array{labels?: array<string, string>, projectId?: string, statuses?: list<string>}  $query
     * @return list<array{
     *   id: string,
     *   projectId: ?string,
     *   status: 'running'|'stopped',
     *   labels: array<string, string>,
     *   createdAt: ?string,
     *   startedAt: ?string,
     *   templateRef: ?string,
     *   volumeName: ?string,
     *   ports: list<array{sandboxPort: int, host: string, port: int}>
     * }>
     */
    public function find(array $query = []): array
    {
        $labelFilters = [];
        foreach (($query['labels'] ?? []) as $k => $v) {
            $labelFilters[] = "{$k}={$v}";
        }
        if (isset($query['projectId']) && $query['projectId'] !== '') {
            $labelFilters[] = "{$this->labelPrefix}.projectId={$query['projectId']}";
        }
        $path = $labelFilters !== []
            ? '/containers/json?all=true&filters='.rawurlencode(json_encode(['label' => $labelFilters], JSON_THROW_ON_ERROR))
            : '/containers/json?all=true';

        $listed = $this->dockerApi($path);
        if (! is_array($listed)) {
            return [];
        }

        $descriptors = [];
        foreach ($listed as $entry) {
            if (! is_array($entry) || ! isset($entry['Id']) || ! is_string($entry['Id'])) {
                continue;
            }
            $descriptor = $this->describe($entry['Id']);
            if ($descriptor === null) {
                $this->log('debug', 'Sandbox vanished between listing and inspection', ['id' => $entry['Id']]);

                continue;
            }
            if (isset($query['statuses']) && ! in_array($descriptor['status'], $query['statuses'], true)) {
                continue;
            }
            $descriptors[] = $descriptor;
        }

        return $descriptors;
    }

    /**
     * @param  array{sandboxId: string, templateId: string, capturePaths?: list<string>, label?: string}  $options
     * @return array{id: string, ref: string, createdAt: string, sizeBytes: ?int, label?: string, inUse: bool}
     */
    public function commitTemplate(array $options): array
    {
        self::assertTemplateId($options['templateId']);
        $capturePaths = $options['capturePaths'] ?? [];
        foreach ($capturePaths as $path) {
            self::assertCapturePath($path);
        }

        $repository = $this->templateRepository();
        $ref = "{$repository}:{$options['templateId']}";
        $captureName = "mol-capture-{$options['templateId']}";

        try {
            $this->dockerApi("/containers/{$captureName}?force=true", 'DELETE');
        } catch (Throwable) {
            // Stale capture container cleanup is best-effort.
        }

        $labels = ["{$this->labelPrefix}.template.id" => $options['templateId']];
        if (isset($options['label']) && $options['label'] !== '') {
            $labels["{$this->labelPrefix}.template.label"] = $options['label'];
        }

        $created = $this->dockerApi('/containers/create?name='.rawurlencode($captureName), 'POST', [
            'Image' => $this->baseImage,
            'Cmd' => ['tail', '-f', '/dev/null'],
            'Labels' => $labels,
            'HostConfig' => [
                'NetworkMode' => 'none',
                'AutoRemove' => false,
                'RestartPolicy' => ['Name' => ''],
                'CapDrop' => ['ALL'],
                'CapAdd' => ['CHOWN', 'SETGID', 'SETUID'],
                'SecurityOpt' => ['no-new-privileges'],
                'Memory' => 2 * 1024 * 1024 * 1024,
                'MemorySwap' => 2 * 1024 * 1024 * 1024,
                'PidsLimit' => 256,
            ],
        ]);
        if (! is_array($created) || ! isset($created['Id']) || ! is_string($created['Id'])) {
            throw new RuntimeException('Failed to create throwaway template capture container');
        }
        $captureId = $created['Id'];

        try {
            $this->dockerApi("/containers/{$captureId}/start", 'POST');

            foreach ($capturePaths as $path) {
                $parent = self::parentOf($path);
                $this->execInCaptureContainer($captureId, "mkdir -p '{$parent}'");
                $archive = $this->dockerDownload('/containers/'.$options['sandboxId'].'/archive?path='.rawurlencode($path), 600_000);
                $this->dockerUpload('/containers/'.$captureId.'/archive?path='.rawurlencode($parent), $archive, 600_000);
                $this->execInCaptureContainer(
                    $captureId,
                    "find '{$path}' -type f -perm /6000 -exec chmod a-s {} + 2>/dev/null; exit 0",
                );
            }

            $params = [
                'container' => $captureId,
                'repo' => $repository,
                'tag' => $options['templateId'],
                'pause' => 'false',
            ];
            if (isset($options['label']) && $options['label'] !== '') {
                $params['comment'] = $options['label'];
            }
            $this->dockerApi('/commit?'.http_build_query($params), 'POST', null, 300_000);
        } finally {
            try {
                $this->dockerApi("/containers/{$captureId}?force=true", 'DELETE');
            } catch (Throwable) {
                // Best-effort cleanup.
            }
        }

        $tpl = $this->getTemplate($options['templateId']);
        if ($tpl === null) {
            throw new RuntimeException(sprintf('Template "%s" was committed as %s but cannot be read back', $options['templateId'], $ref));
        }

        return $tpl;
    }

    /**
     * @return array{id: string, ref: string, createdAt: string, sizeBytes: ?int, label?: string, inUse: bool}|null
     */
    public function getTemplate(string $templateId): ?array
    {
        self::assertTemplateId($templateId);
        $ref = $this->templateRepository().':'.$templateId;
        try {
            $info = $this->dockerApi('/images/'.rawurlencode($ref).'/json');
        } catch (Throwable $error) {
            if ($error->getCode() === 404 || preg_match('/\b404\b|no such image/i', $error->getMessage()) === 1) {
                return null;
            }
            throw $error;
        }
        if (! is_array($info)) {
            return null;
        }
        $inUse = $this->inUseImageRefs();
        $imageId = is_string($info['Id'] ?? null) ? $info['Id'] : '';
        $labels = is_array($info['Config'] ?? null) && is_array($info['Config']['Labels'] ?? null)
            ? $info['Config']['Labels']
            : [];
        $label = $labels["{$this->labelPrefix}.template.label"] ?? null;
        $resolvedId = is_string($labels["{$this->labelPrefix}.template.id"] ?? null)
            ? $labels["{$this->labelPrefix}.template.id"]
            : $templateId;
        $out = [
            'id' => $resolvedId,
            'ref' => $ref,
            'createdAt' => is_string($info['Created'] ?? null) ? $info['Created'] : '',
            'sizeBytes' => is_int($info['Size'] ?? null) ? $info['Size'] : null,
        ];
        if (is_string($label) && $label !== '') {
            $out['label'] = $label;
        }
        $out['inUse'] = self::isImageInUse($inUse, $ref, $imageId);

        return $out;
    }

    /**
     * @param  array{idPrefix?: string}  $options
     * @return list<array{id: string, ref: string, createdAt: string, sizeBytes: ?int, label?: string, inUse: bool}>
     */
    public function listTemplates(array $options = []): array
    {
        $repository = $this->templateRepository();
        $filters = json_encode(['reference' => ["{$repository}:*"]], JSON_THROW_ON_ERROR);
        $images = $this->dockerApi('/images/json?filters='.rawurlencode($filters));
        if (! is_array($images)) {
            return [];
        }
        $inUse = $this->inUseImageRefs();
        $prefix = $repository.':';
        $templates = [];

        foreach ($images as $img) {
            if (! is_array($img)) {
                continue;
            }
            $repoTags = is_array($img['RepoTags'] ?? null) ? $img['RepoTags'] : [];
            $imageId = is_string($img['Id'] ?? null) ? $img['Id'] : '';
            $labels = is_array($img['Labels'] ?? null) ? $img['Labels'] : [];
            $created = is_int($img['Created'] ?? null) ? gmdate('Y-m-d\TH:i:s.000\Z', $img['Created']) : '';
            $size = is_int($img['Size'] ?? null) ? $img['Size'] : null;

            foreach ($repoTags as $tagRef) {
                if (! is_string($tagRef) || ! str_starts_with($tagRef, $prefix)) {
                    continue;
                }
                $id = substr($tagRef, strlen($prefix));
                if ($id === '' || $id === '<none>') {
                    continue;
                }
                if (isset($options['idPrefix']) && ! str_starts_with($id, $options['idPrefix'])) {
                    continue;
                }
                $entry = [
                    'id' => $id,
                    'ref' => $tagRef,
                    'createdAt' => $created,
                    'sizeBytes' => $size,
                ];
                $label = $labels["{$this->labelPrefix}.template.label"] ?? null;
                if (is_string($label) && $label !== '') {
                    $entry['label'] = $label;
                }
                $entry['inUse'] = self::isImageInUse($inUse, $tagRef, $imageId);
                $templates[] = $entry;
            }
        }

        return $templates;
    }

    public function removeTemplate(string $templateId): void
    {
        self::assertTemplateId($templateId);
        $tpl = $this->getTemplate($templateId);
        if ($tpl === null) {
            return;
        }
        if ($tpl['inUse']) {
            throw new RuntimeException(sprintf('Refusing to remove template "%s": a container is currently backed by it', $templateId));
        }
        try {
            $this->dockerApi('/images/'.rawurlencode($tpl['ref']), 'DELETE');
        } catch (Throwable $error) {
            if ($error->getCode() === 404) {
                return;
            }
            throw $error;
        }
    }

    public function publishTemplate(string $templateId): void
    {
        self::assertTemplateId($templateId);
        $registry = $this->assertRegistry();
        $localRef = $this->templateRepository().':'.$templateId;
        $remoteRepo = $registry.'/'.$this->templateRepository();

        $this->dockerApi(
            '/images/'.rawurlencode($localRef).'/tag?repo='.rawurlencode($remoteRepo).'&tag='.rawurlencode($templateId),
            'POST',
            null,
            300_000,
        );
        $res = $this->dockerApi(
            '/images/'.rawurlencode("{$remoteRepo}:{$templateId}").'/push',
            'POST',
            null,
            300_000,
            ['X-Registry-Auth' => $this->templateRegistryAuth()],
        );
        self::assertNoStreamError($res, 'push');
    }

    /**
     * @return array{id: string, ref: string, createdAt: string, sizeBytes: ?int, label?: string, inUse: bool}|null
     */
    public function fetchTemplate(string $templateId): ?array
    {
        self::assertTemplateId($templateId);
        $registry = $this->assertRegistry();
        $remoteRef = $registry.'/'.$this->templateRepository().':'.$templateId;

        try {
            $res = $this->dockerApi(
                '/images/create?fromImage='.rawurlencode($remoteRef),
                'POST',
                null,
                300_000,
                ['X-Registry-Auth' => $this->templateRegistryAuth()],
            );
            self::assertNoStreamError($res, 'pull');
        } catch (Throwable $error) {
            if ($error->getCode() === 404 || preg_match('/not found|manifest unknown/i', $error->getMessage()) === 1) {
                return null;
            }
            throw $error;
        }

        $this->dockerApi(
            '/images/'.rawurlencode($remoteRef).'/tag?repo='.rawurlencode($this->templateRepository()).'&tag='.rawurlencode($templateId),
            'POST',
            null,
            300_000,
        );

        return $this->getTemplate($templateId);
    }

    /**
     * @return array{admits: ?bool, detail: string, headroom: array{diskBytes?: int, inodes?: int, memoryBytes?: int}}
     */
    public function capacity(): array
    {
        $daemonIsLocal = isset($this->endpoint['socketPath']);
        if (! $daemonIsLocal) {
            return [
                'admits' => null,
                'detail' => "The Docker daemon is reached over a TCP endpoint, so this process cannot measure the storage or memory the daemon actually writes to. No headroom is reported rather than reporting this machine's numbers for a different machine.",
                'headroom' => [],
            ];
        }

        $notes = [];
        $headroom = [];
        $rootDir = '/var/lib/docker';

        try {
            $info = $this->dockerApi('/info');
            if (is_array($info) && is_string($info['DockerRootDir'] ?? null) && $info['DockerRootDir'] !== '') {
                $rootDir = $info['DockerRootDir'];
            }
        } catch (Throwable $error) {
            $this->log('warning', 'Could not read DockerRootDir from the daemon — assuming the default', ['error' => $error->getMessage()]);
            $notes[] = "could not read the daemon's storage root, assumed {$rootDir}";
        }

        try {
            if ($this->statfsHook !== null) {
                $stats = ($this->statfsHook)($rootDir);
                $headroom['diskBytes'] = $stats['bavail'] * $stats['bsize'];
                if ($stats['ffree'] > 0) {
                    $headroom['inodes'] = $stats['ffree'];
                }
            } else {
                $free = @disk_free_space($rootDir);
                if ($free === false) {
                    throw new RuntimeException("disk_free_space failed for {$rootDir}");
                }
                $headroom['diskBytes'] = (int) $free;
            }
        } catch (Throwable $error) {
            $this->log('warning', 'Could not measure free space on the daemon storage root', ['rootDir' => $rootDir, 'error' => $error->getMessage()]);
            $notes[] = "free space on {$rootDir} is unmeasurable";
        }

        $memoryBytes = $this->availableMemoryHook !== null
            ? ($this->availableMemoryHook)()
            : self::readAvailableMemoryBytes();
        if ($memoryBytes === null) {
            $notes[] = 'available memory is unreadable on this platform';
        } else {
            $headroom['memoryBytes'] = $memoryBytes;
        }

        return [
            'admits' => null,
            'detail' => $notes !== []
                ? sprintf('Measured the host backing the local Docker daemon (%s); %s.', $rootDir, implode('; ', $notes))
                : sprintf('Measured the host backing the local Docker daemon (%s).', $rootDir),
            'headroom' => $headroom,
        ];
    }

    /**
     * @return array{state: 'filtered'|'open'|'inconclusive', detail: string, remediation?: string}
     */
    public function verifyEgress(): array
    {
        $targets = self::probeTargets();
        if ($targets === []) {
            return [
                'state' => 'inconclusive',
                'detail' => 'No valid literal ip:port probe targets configured.',
                'remediation' => 'Set SANDBOX_EGRESS_PROBE_TARGETS to comma-separated ip:port values.',
            ];
        }

        $timeoutMs = self::intEnv('SANDBOX_EGRESS_PROBE_TIMEOUT_MS', 3000, 500, 15000);
        $network = $this->resolveNetwork();
        $outboundName = self::PROBE_NAME_PREFIX.'o-'.bin2hex(random_bytes(5));

        try {
            $started = $this->startProbeContainer($outboundName, self::buildProbeScript($targets, $timeoutMs), ['NetworkMode' => $network]);
            if (isset($started['failure'])) {
                $outbound = ['result' => 'inconclusive', 'detail' => 'outbound probe could not run: '.$started['failure']];
            } else {
                $code = $this->waitForProbeExit($started['id'], $timeoutMs * count($targets) + 10_000);
                if ($code === self::EXIT_OPEN) {
                    $targetList = implode(' or ', array_map(static fn (array $t): string => "{$t['host']}:{$t['port']}", $targets));
                    $outbound = [
                        'result' => 'reachable',
                        'detail' => "a container on \"{$network}\" reached {$targetList} directly — outbound egress is NOT filtered. ".self::REMEDIATION,
                    ];
                } elseif ($code === self::EXIT_BLOCKED) {
                    $outbound = [
                        'result' => 'blocked',
                        'detail' => sprintf('raw connects from "%s" to %d public target(s) were refused or timed out', $network, count($targets)),
                    ];
                } else {
                    $outbound = [
                        'result' => 'inconclusive',
                        'detail' => sprintf('outbound probe exited %s — it did not complete its attempts', $code === null ? 'null' : (string) $code),
                    ];
                }
            }
        } finally {
            $this->removeProbeContainer($outboundName);
        }

        if ($outbound['result'] === 'reachable') {
            return ['state' => 'open', 'detail' => $outbound['detail'], 'remediation' => self::REMEDIATION];
        }

        $hostBound = $this->probeHostPort($network, $timeoutMs);
        if ($hostBound['result'] === 'reachable') {
            return ['state' => 'open', 'detail' => $hostBound['detail'], 'remediation' => self::REMEDIATION];
        }

        if ($outbound['result'] === 'blocked' && $hostBound['result'] === 'blocked') {
            return [
                'state' => 'filtered',
                'detail' => sprintf('%s; %s.', $outbound['detail'], $hostBound['detail']),
            ];
        }

        $reasons = [];
        if ($outbound['result'] !== 'blocked') {
            $reasons[] = $outbound['detail'];
        }
        if ($hostBound['result'] !== 'blocked') {
            $reasons[] = $hostBound['detail'];
        }

        return [
            'state' => 'inconclusive',
            'detail' => implode('; ', $reasons),
            'remediation' => self::REMEDIATION,
        ];
    }

    /**
     * @internal
     *
     * @param  array<string, mixed>|null  $body
     * @param  array<string, string>  $headers
     */
    public function dockerApi(
        string $path,
        string $method = 'GET',
        ?array $body = null,
        int $timeoutMs = 30_000,
        array $headers = [],
    ): mixed {
        $this->ensureEndpointSafety();
        $options = [
            'timeout' => max(1.0, $timeoutMs / 1000.0),
            'headers' => $headers,
        ];
        if ($body !== null) {
            $options['headers']['Content-Type'] = 'application/json';
            $options['body'] = json_encode($body, JSON_THROW_ON_ERROR);
        }

        try {
            $response = $this->http->request($method, "/v1.44{$path}", $options);
        } catch (GuzzleException $e) {
            throw new RuntimeException($e->getMessage(), 0, $e);
        }

        $status = $response->getStatusCode();
        $text = (string) $response->getBody();
        if ($status >= 400) {
            throw new RuntimeException("Docker API {$method} {$path}: {$status} {$text}", $status);
        }
        if ($text === '') {
            return '';
        }
        $decoded = json_decode($text, true);

        return json_last_error() === JSON_ERROR_NONE ? $decoded : $text;
    }

    /**
     * @internal
     *
     * @param  array<string, mixed>|null  $body
     */
    public function dockerApiRaw(string $path, string $method = 'GET', ?array $body = null): string
    {
        $this->ensureEndpointSafety();
        $options = ['timeout' => 600.0];
        if ($body !== null) {
            $options['headers'] = ['Content-Type' => 'application/json'];
            $options['body'] = json_encode($body, JSON_THROW_ON_ERROR);
        }

        try {
            $response = $this->http->request($method, "/v1.44{$path}", $options);
        } catch (GuzzleException $e) {
            throw new RuntimeException($e->getMessage(), 0, $e);
        }

        $status = $response->getStatusCode();
        $raw = (string) $response->getBody();
        if ($status >= 400) {
            throw new RuntimeException("Docker API {$method} {$path}: {$status} {$raw}", $status);
        }

        return $raw;
    }

    /**
     * @internal
     */
    public function dockerDownload(string $path, int $timeoutMs = 600_000): string
    {
        $this->ensureEndpointSafety();
        try {
            $response = $this->http->request('GET', "/v1.44{$path}", [
                'timeout' => max(1.0, $timeoutMs / 1000.0),
            ]);
        } catch (GuzzleException $e) {
            throw new RuntimeException($e->getMessage(), 0, $e);
        }

        $status = $response->getStatusCode();
        $raw = (string) $response->getBody();
        if ($status >= 400) {
            throw new RuntimeException("Docker API GET {$path}: {$status} {$raw}", $status);
        }

        return $raw;
    }

    /**
     * @internal
     */
    public function dockerUpload(string $path, string $archiveBytes, int $timeoutMs = 600_000): void
    {
        $this->ensureEndpointSafety();
        try {
            $response = $this->http->request('PUT', "/v1.44{$path}", [
                'timeout' => max(1.0, $timeoutMs / 1000.0),
                'headers' => ['Content-Type' => 'application/x-tar'],
                'body' => $archiveBytes,
            ]);
        } catch (GuzzleException $e) {
            throw new RuntimeException($e->getMessage(), 0, $e);
        }

        $status = $response->getStatusCode();
        if ($status >= 400) {
            throw new RuntimeException("Docker API PUT {$path}: {$status} ".(string) $response->getBody(), $status);
        }
    }

    /**
     * @internal
     */
    public function exportContainerFiles(string $containerId, string $path): string
    {
        self::assertAbsolutePath($path);

        return $this->dockerDownload("/containers/{$containerId}/archive?path=".rawurlencode($path), 600_000);
    }

    /**
     * @internal
     */
    public function importContainerFiles(string $containerId, string $path, string $archiveBytes): void
    {
        self::assertAbsolutePath($path);
        $this->dockerUpload("/containers/{$containerId}/archive?path=".rawurlencode($path), $archiveBytes, 600_000);

        try {
            $created = $this->dockerApi("/containers/{$containerId}/exec", 'POST', [
                'Cmd' => ['sh', '-c', 'chown -R --reference=/workspace '.self::shellQuote($path).' || true'],
                'User' => 'root',
                'AttachStdout' => false,
                'AttachStderr' => false,
            ]);
            if (is_array($created) && is_string($created['Id'] ?? null) && $created['Id'] !== '') {
                $this->dockerApi('/exec/'.$created['Id'].'/start', 'POST', ['Detach' => false, 'Tty' => false]);
            }
        } catch (Throwable) {
            // Best-effort ownership repair.
        }
    }

    /**
     * @internal
     */
    public function previewUrlForPort(?int $port = null): string
    {
        return str_replace('{port}', (string) ($port ?? 5173), $this->previewUrlTemplate);
    }

    /**
     * @internal
     *
     * @param  array<string, mixed>  $context
     */
    public function log(string $level, string $message, array $context = []): void
    {
        if ($this->bonds === null) {
            return;
        }
        $writer = $this->bonds->get('logger');
        if ($writer instanceof LogWriter) {
            match ($level) {
                'trace' => $writer->trace($message, $context),
                'debug' => $writer->debug($message, $context),
                'info' => $writer->info($message, $context),
                'error' => $writer->error($message, $context),
                default => $writer->warn($message, $context),
            };
        }
    }

    private function buildSandbox(string $containerId, string $initialStatus): DockerSandbox
    {
        $this->assertContainerId($containerId);

        return new DockerSandbox($this, $containerId, $initialStatus);
    }

    private function assertContainerId(string $id): void
    {
        if (preg_match(self::CONTAINER_ID_SHAPE, $id) !== 1) {
            throw new RuntimeException('Invalid sandbox container id: '.json_encode($id, JSON_THROW_ON_ERROR));
        }
    }

    private static function assertAbsolutePath(string $path): void
    {
        if (! str_starts_with($path, '/') || str_contains($path, '..') || str_contains($path, "\0")) {
            throw new RuntimeException(
                sprintf(
                    'Invalid sandbox path %s: must be absolute and free of ".." segments',
                    json_encode(substr($path, 0, 64), JSON_THROW_ON_ERROR),
                ),
            );
        }
    }

    private static function assertCapturePath(string $path): void
    {
        if (preg_match('/^\/[^\0\'"`$\\\\\n]*$/', $path) !== 1 || str_contains($path, '..')) {
            throw new RuntimeException(
                sprintf('Invalid capture path %s: must be absolute', json_encode(substr($path, 0, 64), JSON_THROW_ON_ERROR)),
            );
        }
    }

    private static function parentOf(string $path): string
    {
        $trimmed = (strlen($path) > 1 && str_ends_with($path, '/')) ? substr($path, 0, -1) : $path;
        $index = strrpos($trimmed, '/');

        return ($index === false || $index <= 0) ? '/' : substr($trimmed, 0, $index);
    }

    private function execInCaptureContainer(string $containerId, string $command): void
    {
        $created = $this->dockerApi("/containers/{$containerId}/exec", 'POST', [
            'Cmd' => ['sh', '-c', $command],
            'AttachStdout' => true,
            'AttachStderr' => true,
        ]);
        if (! is_array($created) || ! is_string($created['Id'] ?? null)) {
            throw new RuntimeException("Failed to create capture exec for: {$command}");
        }
        $this->dockerApi('/exec/'.$created['Id'].'/start', 'POST', ['Detach' => false, 'Tty' => false]);
        $inspected = $this->dockerApi('/exec/'.$created['Id'].'/json');
        $exitCode = is_array($inspected) ? ($inspected['ExitCode'] ?? null) : null;
        if ($exitCode !== 0) {
            throw new RuntimeException(sprintf('Command failed inside capture container (exit %s): %s', is_scalar($exitCode) ? (string) $exitCode : 'null', $command));
        }
    }

    private function findContainerIdByLabel(string $key, string $value): ?string
    {
        $filters = json_encode(['label' => ["{$key}={$value}"]], JSON_THROW_ON_ERROR);
        $containers = $this->dockerApi('/containers/json?all=true&filters='.rawurlencode($filters));
        if (is_array($containers) && isset($containers[0]) && is_array($containers[0]) && is_string($containers[0]['Id'] ?? null) && $containers[0]['Id'] !== '') {
            return $containers[0]['Id'];
        }

        return null;
    }

    private function resolveNetwork(): string
    {
        if ($this->configNetwork !== null) {
            return $this->configNetwork;
        }
        $env = getenv('SANDBOX_DOCKER_NETWORK');

        return (is_string($env) && $env !== '') ? $env : self::DEFAULT_SANDBOX_NETWORK;
    }

    private function resolvePublishHostIp(): string
    {
        $env = getenv('DOCKER_PUBLISH_HOST_IP');
        $raw = $this->configPublishHostIp ?? (is_string($env) && $env !== '' ? $env : '127.0.0.1');
        $value = trim($raw);
        if (filter_var($value, FILTER_VALIDATE_IP) === false) {
            throw new RuntimeException(
                sprintf(
                    'DOCKER_PUBLISH_HOST_IP/publishHostIp must be an IP address (got %s); a hostname would need Docker to resolve it at bind time, when it may answer differently.',
                    json_encode($raw, JSON_THROW_ON_ERROR),
                ),
            );
        }
        $wildcard = $value === '0.0.0.0' || $value === '::';
        if ($wildcard && self::isProduction()) {
            $override = getenv('MOL_DOCKER_ALLOW_PUBLIC_BINDS');
            if ($override !== '1' && $override !== 'true') {
                throw new RuntimeException(
                    'Publishing sandbox ports on every interface (0.0.0.0/::) while NODE_ENV=production — refusing. Bind a specific IP the front can reach, or set MOL_DOCKER_ALLOW_PUBLIC_BINDS=1 to explicitly accept exposing every published port of every sandbox on this daemon.',
                );
            }
            if (! $this->publicBindOverrideWarned) {
                $this->publicBindOverrideWarned = true;
                $this->log(
                    'warning',
                    'Sandbox ports bind EVERY interface (MOL_DOCKER_ALLOW_PUBLIC_BINDS accepted) — every published port of every sandbox on this daemon is reachable from every network it touches. Firewall the host so only the front can dial them.',
                );
            }
        }

        return $value;
    }

    private function ensureSandboxNetwork(): void
    {
        if ($this->networkEnsured) {
            return;
        }
        $network = $this->resolveNetwork();
        if ($network === 'bridge') {
            if (self::isProduction()) {
                throw new RuntimeException(
                    sprintf(
                        'Sandbox network "bridge" is forbidden in production (via SANDBOX_DOCKER_NETWORK or config.network): the shared docker bridge has inter-container communication enabled, so one tenant can reach another tenant\'s sandbox dev-server ports by IP (C1-1). Use the isolated default ("%s") or a dedicated ICC-off network.',
                        self::DEFAULT_SANDBOX_NETWORK,
                    ),
                );
            }
            $this->log(
                'warning',
                'Sandbox network is the shared docker "bridge" — NO cross-tenant isolation (C1-1). Use the isolated default network (unset SANDBOX_DOCKER_NETWORK / config.network).',
            );
            $this->networkEnsured = true;

            return;
        }
        $this->networkEnsured = true;
        try {
            $this->dockerApi('/networks/create', 'POST', [
                'Name' => $network,
                'Driver' => 'bridge',
                'CheckDuplicate' => true,
                'Options' => ['com.docker.network.bridge.enable_icc' => 'false'],
            ]);
            $this->log('info', 'Sandbox network ready', ['network' => $network]);
        } catch (Throwable $error) {
            $msg = $error->getMessage();
            if ($error->getCode() === 409 || str_contains($msg, '409') || stripos($msg, 'already exists') !== false) {
                $this->log('debug', 'Sandbox network already exists', ['network' => $network]);
            } else {
                $this->log('warning', 'Failed to ensure sandbox network', ['network' => $network, 'error' => $msg]);
            }
        }
    }

    private function ensureEndpointSafety(): void
    {
        if ($this->endpointSafetyChecked) {
            return;
        }
        if (! $this->endpointFromDockerHostEnv || ! isset($this->endpoint['host'])) {
            $this->endpointSafetyChecked = true;

            return;
        }
        if (! self::isProduction()) {
            $this->endpointSafetyChecked = true;

            return;
        }
        $override = getenv('MOL_DOCKER_ALLOW_PLAIN_TCP');
        if ($override === '1' || $override === 'true') {
            if (! $this->plainTcpOverrideWarned) {
                $this->plainTcpOverrideWarned = true;
                $this->log(
                    'warning',
                    'DOCKER_HOST selects a PLAIN-TCP Docker endpoint while NODE_ENV=production — container control traffic (incl. exec payloads) crosses the network unencrypted. Accepted only because MOL_DOCKER_ALLOW_PLAIN_TCP is set; prefer a unix socket or a TLS-terminating proxy.',
                );
            }
            $this->endpointSafetyChecked = true;

            return;
        }
        throw new RuntimeException(
            'DOCKER_HOST selects a plain-TCP (unencrypted, unauthenticated) Docker endpoint and NODE_ENV=production — refusing. Set MOL_DOCKER_ALLOW_PLAIN_TCP=1 to explicitly accept the risk, or point the provider at a unix socket / TLS-terminating proxy.',
        );
    }

    private static function isProduction(): bool
    {
        return getenv('NODE_ENV') === 'production';
    }

    /**
     * @param  array<string, mixed>  $info
     * @return array{
     *   id: string,
     *   projectId: ?string,
     *   status: 'running'|'stopped',
     *   labels: array<string, string>,
     *   createdAt: ?string,
     *   startedAt: ?string,
     *   templateRef: ?string,
     *   volumeName: ?string,
     *   ports: list<array{sandboxPort: int, host: string, port: int}>
     * }
     */
    private function toDescriptor(array $info): array
    {
        $config = is_array($info['Config'] ?? null) ? $info['Config'] : [];
        $rawLabels = is_array($config['Labels'] ?? null) ? $config['Labels'] : [];
        $labels = [];
        foreach ($rawLabels as $k => $v) {
            if (is_string($k) && is_scalar($v)) {
                $labels[$k] = (string) $v;
            }
        }
        $state = is_array($info['State'] ?? null) ? $info['State'] : [];
        $startedAt = is_string($state['StartedAt'] ?? null) ? $state['StartedAt'] : null;

        $volumeFromMount = null;
        if (is_array($info['Mounts'] ?? null)) {
            foreach ($info['Mounts'] as $mount) {
                if (is_array($mount) && ($mount['Type'] ?? null) === 'volume' && is_string($mount['Name'] ?? null)) {
                    $volumeFromMount = $mount['Name'];
                    break;
                }
            }
        }

        $advertisedHost = $this->endpoint['host'] ?? null;
        $ports = [];
        $networkSettings = is_array($info['NetworkSettings'] ?? null) ? $info['NetworkSettings'] : [];
        $rawPorts = is_array($networkSettings['Ports'] ?? null) ? $networkSettings['Ports'] : [];
        foreach ($rawPorts as $spec => $bindings) {
            if (! is_string($spec) || ! is_array($bindings)) {
                continue;
            }
            $specParts = explode('/', $spec, 2);
            if (! ctype_digit($specParts[0])) {
                continue;
            }
            $sandboxPort = (int) $specParts[0];
            foreach ($bindings as $binding) {
                if (! is_array($binding)) {
                    continue;
                }
                $hostPortStr = is_string($binding['HostPort'] ?? null) ? $binding['HostPort'] : '';
                if (! ctype_digit($hostPortStr) || (int) $hostPortStr <= 0) {
                    continue;
                }
                $hostIp = is_string($binding['HostIp'] ?? null) ? $binding['HostIp'] : '';
                $bindAll = $hostIp === '' || $hostIp === '0.0.0.0' || $hostIp === '::';
                $ports[] = [
                    'sandboxPort' => $sandboxPort,
                    'host' => $bindAll ? ($advertisedHost ?? '127.0.0.1') : $hostIp,
                    'port' => (int) $hostPortStr,
                ];
            }
        }

        return [
            'id' => is_string($info['Id'] ?? null) ? $info['Id'] : '',
            'projectId' => $labels["{$this->labelPrefix}.projectId"] ?? null,
            'status' => ($state['Running'] ?? false) === true ? 'running' : 'stopped',
            'labels' => $labels,
            'createdAt' => is_string($info['Created'] ?? null) ? $info['Created'] : null,
            'startedAt' => ($startedAt === null || $startedAt === '' || $startedAt === self::NEVER_STARTED) ? null : $startedAt,
            'templateRef' => is_string($config['Image'] ?? null)
                ? $config['Image']
                : (is_string($info['Image'] ?? null) ? $info['Image'] : null),
            'volumeName' => $labels["{$this->labelPrefix}.volumeName"] ?? $volumeFromMount,
            'ports' => $ports,
        ];
    }

    /**
     * @return list<string>|null
     */
    private function inUseImageRefs(): ?array
    {
        try {
            $containers = $this->dockerApi('/containers/json?all=true');
            if (! is_array($containers)) {
                return [];
            }
            $refs = [];
            foreach ($containers as $c) {
                if (! is_array($c)) {
                    continue;
                }
                if (is_string($c['Image'] ?? null) && $c['Image'] !== '') {
                    $refs[] = $c['Image'];
                }
                if (is_string($c['ImageID'] ?? null) && $c['ImageID'] !== '') {
                    $refs[] = preg_replace('/^sha256:/', '', $c['ImageID']) ?? $c['ImageID'];
                }
            }

            return array_values(array_unique($refs));
        } catch (Throwable $error) {
            $this->log('warning', 'Could not list containers to determine template usage — assuming in use', ['error' => $error->getMessage()]);

            return null;
        }
    }

    /**
     * @param  list<string>|null  $inUse
     */
    private static function isImageInUse(?array $inUse, string $ref, string $imageId): bool
    {
        if ($inUse === null) {
            return true;
        }
        if (in_array($ref, $inUse, true)) {
            return true;
        }
        $bare = preg_replace('/^sha256:/', '', $imageId) ?? $imageId;
        if ($bare === '') {
            return false;
        }
        foreach ($inUse as $used) {
            if ($used === $bare || str_starts_with($bare, $used) || str_starts_with($used, $bare)) {
                return true;
            }
        }

        return false;
    }

    private function templateRepository(): string
    {
        if ($this->configTemplateRepository !== null && $this->configTemplateRepository !== '') {
            return $this->configTemplateRepository;
        }
        $env = getenv('SANDBOX_TEMPLATE_REPOSITORY');

        return (is_string($env) && $env !== '') ? $env : self::DEFAULT_TEMPLATE_REPOSITORY;
    }

    private function assertRegistry(): string
    {
        $registry = $this->configTemplateRegistry;
        if ($registry === null || $registry === '') {
            $env = getenv('SANDBOX_TEMPLATE_REGISTRY');
            $registry = is_string($env) ? $env : '';
        }
        if ($registry === '') {
            throw new RuntimeException(
                'No shared template store is configured for the Docker sandbox provider. Set `templateRegistry` (or SANDBOX_TEMPLATE_REGISTRY) to a Docker registry host to publish and fetch templates across hosts.',
            );
        }

        return $registry;
    }

    private function templateRegistryAuth(): string
    {
        if ($this->configTemplateRegistryAuth !== null && $this->configTemplateRegistryAuth !== '') {
            return $this->configTemplateRegistryAuth;
        }
        $env = getenv('SANDBOX_TEMPLATE_REGISTRY_AUTH');

        return (is_string($env) && $env !== '') ? $env : base64_encode('{}');
    }

    private static function readAvailableMemoryBytes(): ?int
    {
        $meminfo = @file_get_contents('/proc/meminfo');
        if (is_string($meminfo) && preg_match('/^MemAvailable:\s+(\d+)\s+kB/m', $meminfo, $m) === 1) {
            $kb = (int) $m[1];
            if ($kb > 0) {
                return $kb * 1024;
            }
        }

        return null;
    }

    private static function intEnv(string $name, int $fallback, int $min, int $max): int
    {
        $raw = getenv($name);
        $value = (is_string($raw) && preg_match('/^-?\d+$/', trim($raw)) === 1) ? (int) trim($raw) : $fallback;

        return min($max, max($min, $value));
    }

    /**
     * @return list<array{host: string, port: int}>
     */
    private static function probeTargets(): array
    {
        $env = getenv('SANDBOX_EGRESS_PROBE_TARGETS');
        $raw = is_string($env) ? $env : '1.1.1.1:443,8.8.8.8:443';
        $targets = [];
        foreach (explode(',', $raw) as $entry) {
            if (preg_match('/^\s*(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})\s*$/', $entry, $m) !== 1) {
                continue;
            }
            $port = (int) $m[2];
            if (filter_var($m[1], FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) !== false && $port > 0 && $port < 65536) {
                $targets[] = ['host' => $m[1], 'port' => $port];
            }
        }

        return $targets;
    }

    /**
     * @return array<int, true>
     */
    private static function allowedHostPorts(): array
    {
        $env = getenv('SANDBOX_ALLOWED_HOST_PORTS');
        if (is_string($env) && $env !== '') {
            $raw = $env;
        } else {
            $p1 = getenv('SANDBOX_EGRESS_PROXY_PORT');
            $p2 = getenv('SANDBOX_DB_PORT');
            $p3 = getenv('MINIO_PORT');
            $raw = implode(',', [
                is_string($p1) && $p1 !== '' ? $p1 : '3129',
                is_string($p2) && $p2 !== '' ? $p2 : '5432',
                is_string($p3) && $p3 !== '' ? $p3 : '9000',
            ]);
        }
        $ports = [];
        foreach (explode(',', $raw) as $entry) {
            $trimmed = trim($entry);
            if (ctype_digit($trimmed)) {
                $port = (int) $trimmed;
                if ($port > 0 && $port < 65536) {
                    $ports[$port] = true;
                }
            }
        }

        return $ports;
    }

    /**
     * @param  array<string, mixed>  $hostConfig
     * @return array{id: string}|array{failure: string}
     */
    private function startProbeContainer(string $name, string $script, array $hostConfig): array
    {
        try {
            $created = $this->dockerApi('/containers/create?name='.rawurlencode($name), 'POST', [
                'Image' => $this->baseImage,
                'Cmd' => ['node', '-e', $script],
                'Env' => [
                    'HTTP_PROXY=',
                    'HTTPS_PROXY=',
                    'http_proxy=',
                    'https_proxy=',
                    'NO_PROXY=',
                    'no_proxy=',
                    'NODE_USE_ENV_PROXY=',
                    'NODE_OPTIONS=',
                ],
                'Labels' => ["{$this->labelPrefix}.egress-probe" => 'true'],
                'Tty' => true,
                'HostConfig' => array_merge([
                    'AutoRemove' => false,
                    'RestartPolicy' => ['Name' => ''],
                    'Memory' => 128 * 1024 * 1024,
                    'MemorySwap' => 128 * 1024 * 1024,
                    'NanoCPUs' => 250_000_000,
                    'PidsLimit' => 32,
                    'CapDrop' => ['ALL'],
                    'SecurityOpt' => ['no-new-privileges'],
                    'ReadonlyRootfs' => true,
                    'Tmpfs' => ['/tmp' => 'rw,noexec,nosuid,size=8m'],
                ], $hostConfig),
            ]);
            if (! is_array($created) || ! is_string($created['Id'] ?? null)) {
                return ['failure' => 'Docker returned no probe container id'];
            }
            $this->dockerApi('/containers/'.$created['Id'].'/start', 'POST');

            return ['id' => $created['Id']];
        } catch (Throwable $error) {
            return ['failure' => $error->getMessage()];
        }
    }

    private function removeProbeContainer(string $ref): void
    {
        try {
            $this->dockerApi('/containers/'.rawurlencode($ref).'?force=true', 'DELETE');
        } catch (Throwable $error) {
            $this->log('warning', 'Failed to remove egress probe container', ['ref' => $ref, 'error' => $error->getMessage()]);
        }
    }

    private function waitForProbeExit(string $id, int $timeoutMs): ?int
    {
        try {
            $waited = $this->dockerApi("/containers/{$id}/wait", 'POST', null, $timeoutMs);

            return is_array($waited) && is_int($waited['StatusCode'] ?? null) ? $waited['StatusCode'] : null;
        } catch (Throwable) {
            return null;
        }
    }

    private function resolveHostGatewayIp(): ?string
    {
        try {
            $info = $this->dockerApi('/info');
            if (is_array($info) && is_string($info['HostGatewayIP'] ?? null) && filter_var($info['HostGatewayIP'], FILTER_VALIDATE_IP) !== false) {
                return $info['HostGatewayIP'];
            }
        } catch (Throwable) {
            // Fall through to bridge lookup.
        }
        try {
            $bridge = $this->dockerApi('/networks/bridge');
            if (is_array($bridge) && is_array($bridge['IPAM'] ?? null) && is_array($bridge['IPAM']['Config'] ?? null)) {
                foreach ($bridge['IPAM']['Config'] as $entry) {
                    if (is_array($entry) && is_string($entry['Gateway'] ?? null) && filter_var($entry['Gateway'], FILTER_VALIDATE_IP) !== false) {
                        return $entry['Gateway'];
                    }
                }
            }
        } catch (Throwable) {
            // Unreachable.
        }

        return null;
    }

    /**
     * @return array{result: 'reachable'|'blocked'|'inconclusive', detail: string}
     */
    private function probeHostPort(string $network, int $timeoutMs): array
    {
        $gateway = $this->resolveHostGatewayIp();
        if ($gateway === null) {
            return [
                'result' => 'inconclusive',
                'detail' => 'could not determine the host-gateway IP, so the INPUT-chain deny (host-bound ports: SSH, Redis, monitoring, the MinIO console, this API) could not be verified. '.self::REMEDIATION,
            ];
        }
        $allowed = self::allowedHostPorts();
        $port = 0;
        for ($attempt = 0; $attempt < 8 && $port === 0; $attempt++) {
            $candidate = random_int(41000, 44999);
            if (! isset($allowed[$candidate])) {
                $port = $candidate;
            }
        }
        if ($port === 0) {
            return [
                'result' => 'inconclusive',
                'detail' => 'every candidate port collided with SANDBOX_ALLOWED_HOST_PORTS',
            ];
        }

        $listenerName = self::PROBE_NAME_PREFIX.'l-'.bin2hex(random_bytes(5));
        $clientName = self::PROBE_NAME_PREFIX.'c-'.bin2hex(random_bytes(5));
        try {
            $listener = $this->startProbeContainer($listenerName, self::buildListenerScript($port, $timeoutMs + 5000), ['NetworkMode' => 'host']);
            if (isset($listener['failure'])) {
                return ['result' => 'inconclusive', 'detail' => 'host listener could not start: '.$listener['failure'].' (INPUT-chain deny unverified)'];
            }

            $readyBudget = self::intEnv('SANDBOX_EGRESS_LISTENER_READY_MS', 5000, 100, 30000);
            $ready = false;
            for ($waited = 0; $waited < $readyBudget; $waited += 100) {
                try {
                    $logs = $this->dockerApi('/containers/'.$listener['id'].'/logs?stdout=1&stderr=1');
                    if (is_string($logs) && str_contains($logs, self::LISTENER_READY_MARKER)) {
                        $ready = true;
                        break;
                    }
                } catch (Throwable) {
                    // Retry.
                }
                if ($this->sleepHook !== null) {
                    ($this->sleepHook)(100);
                } else {
                    usleep(100_000);
                }
            }
            if (! $ready) {
                return ['result' => 'inconclusive', 'detail' => "listener on {$gateway}:{$port} never reported ready (INPUT-chain deny unverified)"];
            }

            $client = $this->startProbeContainer(
                $clientName,
                self::buildProbeScript([['host' => $gateway, 'port' => $port]], $timeoutMs),
                ['NetworkMode' => $network],
            );
            if (isset($client['failure'])) {
                return ['result' => 'inconclusive', 'detail' => 'host-port client could not start: '.$client['failure'].' (INPUT-chain deny unverified)'];
            }
            $code = $this->waitForProbeExit($client['id'], $timeoutMs + 10_000);
            if ($code === self::EXIT_OPEN) {
                return [
                    'result' => 'reachable',
                    'detail' => "a container on \"{$network}\" opened TCP to the host at {$gateway}:{$port}, which is NOT an allowed host port. The INPUT-chain deny is not in effect, so sandboxes can reach host-bound services (SSH, Redis, monitoring, the MinIO console, this API). ".self::REMEDIATION,
                ];
            }
            if ($code === self::EXIT_BLOCKED) {
                return ['result' => 'blocked', 'detail' => "host {$gateway}:{$port} refused (INPUT deny verified)"];
            }

            return ['result' => 'inconclusive', 'detail' => sprintf('host-port probe exited %s (INPUT-chain deny unverified)', $code === null ? 'null' : (string) $code)];
        } catch (Throwable $error) {
            return ['result' => 'inconclusive', 'detail' => $error->getMessage()];
        } finally {
            $this->removeProbeContainer($listenerName);
            $this->removeProbeContainer($clientName);
        }
    }
}
