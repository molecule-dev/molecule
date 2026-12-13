<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use Molecule\Bonds;
use RuntimeException;
use Throwable;

final class E2bCodeSandbox
{
    public const int DEFAULT_PREVIEW_PORT = 5173;

    public const int DEFAULT_TIMEOUT_MS = 3_600_000;

    public const string ALL_TRAFFIC = '0.0.0.0/0';

    public const string EGRESS_PROBE_ALLOW = 'registry.npmjs.org';

    public const string EGRESS_PROBE_DENY = 'example.com';

    /** @var list<string> */
    public const array NON_PUBLIC_IPV4_CIDRS = [
        '10.0.0.0/8',
        '100.64.0.0/10',
        '127.0.0.0/8',
        '169.254.0.0/16',
        '172.16.0.0/12',
        '192.0.0.0/24',
        '192.0.2.0/24',
        '192.168.0.0/16',
        '198.18.0.0/15',
        '198.51.100.0/24',
        '203.0.113.0/24',
        '224.0.0.0/4',
        '240.0.0.0/4',
    ];

    public readonly string $name;

    /** @var array{longLived: bool, routable: bool} */
    public readonly array $hostingCapabilities;

    private string $apiKey;

    private string $templateId;

    private int $defaultPreviewPort;

    private int $defaultTimeoutMs;

    /** @var list<string> */
    private array $defaultAllowOut;

    private ?object $readHandleStore;

    /** @var array<string, object> */
    private array $readHandles = [];

    private ?object $clientOverride;

    private ?object $defaultClientCache = null;

    private ?ClientInterface $http;

    private string $apiBaseUrl;

    /**
     * @param  array{
     *   apiKey?: string,
     *   templateId?: string,
     *   defaultPreviewPort?: int,
     *   defaultTimeoutMs?: int,
     *   defaultAllowOut?: list<string>,
     *   readHandleStore?: object,
     *   apiBaseUrl?: string
     * }  $config
     */
    public function __construct(
        array $config = [],
        ?object $clientOverride = null,
        ?ClientInterface $http = null,
        ?Bonds $bonds = null,
    ) {
        unset($bonds);
        $this->name = 'e2b';
        $this->hostingCapabilities = ['longLived' => false, 'routable' => false];

        $envKey = getenv('E2B_API_KEY');
        $envTpl = getenv('E2B_TEMPLATE_ID');
        $this->apiKey = $config['apiKey'] ?? (is_string($envKey) ? $envKey : '');
        $this->templateId = $config['templateId'] ?? (is_string($envTpl) && $envTpl !== '' ? $envTpl : 'base');
        $this->defaultPreviewPort = $config['defaultPreviewPort'] ?? self::DEFAULT_PREVIEW_PORT;
        $this->defaultTimeoutMs = $config['defaultTimeoutMs'] ?? self::DEFAULT_TIMEOUT_MS;
        $this->defaultAllowOut = $config['defaultAllowOut'] ?? [];
        $this->readHandleStore = $config['readHandleStore'] ?? null;
        $this->clientOverride = $clientOverride;
        $this->http = $http;
        $this->apiBaseUrl = rtrim($config['apiBaseUrl'] ?? 'https://api.e2b.dev', '/');
    }

    /**
     * @param  list<string>  $allowOut
     * @return array{allowOut: list<string>, denyOut: list<string>}
     */
    public static function denyByDefault(array $allowOut): array
    {
        return ['allowOut' => $allowOut, 'denyOut' => [self::ALL_TRAFFIC]];
    }

    /**
     * @return array{denyOut: list<string>}
     */
    public static function publicInternetOnly(): array
    {
        return ['denyOut' => self::NON_PUBLIC_IPV4_CIDRS];
    }

    /**
     * @param  array{snapshotId: string, names?: list<string>}  $snapshot
     */
    public static function bareSnapshotName(array $snapshot): string
    {
        $names = $snapshot['names'] ?? [];
        $full = $names !== [] ? $names[0] : $snapshot['snapshotId'];
        $colonIdx = strrpos($full, ':');
        $withoutTag = $colonIdx !== false ? substr($full, 0, $colonIdx) : $full;
        $slashIdx = strrpos($withoutTag, '/');

        return $slashIdx !== false ? substr($withoutTag, $slashIdx + 1) : $withoutTag;
    }

    /**
     * @param  array{allowed: string, deniedHost: string, deniedIp: string}  $codes
     * @return array{state: 'filtered'|'open'|'inconclusive', detail: string, remediation?: string}
     */
    public static function classifyEgressProbe(array $codes): array
    {
        $allowed = $codes['allowed'];
        $deniedHost = $codes['deniedHost'];
        $deniedIp = $codes['deniedIp'];

        $answered = static fn (string $c): bool => preg_match('/^[1-5]\d\d$/', $c) === 1;
        $blocked = static fn (string $c): bool => $c === '' || preg_match('/^0+$/', $c) === 1;

        if ($answered($deniedHost) || $answered($deniedIp)) {
            return [
                'state' => 'open',
                'detail' => "Non-allow-listed egress was reachable (host={$deniedHost}, rawIP={$deniedIp}, allowed={$allowed}).",
                'remediation' => 'Ensure updateNetwork applies allowOut + denyOut:[0.0.0.0/0]; check the E2B account supports network policy.',
            ];
        }
        if (! $answered($allowed)) {
            return [
                'state' => 'inconclusive',
                'detail' => "probe sandbox had no network (allowed={$allowed}; host={$deniedHost}, rawIP={$deniedIp}).",
                'remediation' => 'The allow-listed control host did not answer, so the probe observed nothing. Check the sandbox template / E2B networking.',
            ];
        }
        if ($blocked($deniedHost) && $blocked($deniedIp)) {
            return [
                'state' => 'filtered',
                'detail' => sprintf(
                    'deny-by-default verified: %s=%s reachable; %s=%s and raw IP=%s blocked.',
                    self::EGRESS_PROBE_ALLOW,
                    $allowed,
                    self::EGRESS_PROBE_DENY,
                    $deniedHost,
                    $deniedIp,
                ),
            ];
        }

        return [
            'state' => 'inconclusive',
            'detail' => "Egress probe output was unreadable (host={$deniedHost}, rawIP={$deniedIp}, allowed={$allowed}).",
        ];
    }

    public static function shellQuote(string $value): string
    {
        return "'".str_replace("'", "'\\''", $value)."'";
    }

    /**
     * @param  array{
     *   projectId: string,
     *   templateId?: string,
     *   env?: array<string, string>,
     *   labels?: array<string, string>,
     *   volumeName?: string,
     *   volumeMountPath?: string
     * }  $config
     */
    public function create(array $config): E2bSandbox
    {
        return $this->createSandbox($config, 'pause');
    }

    public function get(string $id): ?E2bSandbox
    {
        return $this->connectHandle($id, true);
    }

    /**
     * @return array{readFileBytes: \Closure(string): string}|null
     */
    public function readOnly(string $id): ?array
    {
        $client = $this->client();
        if (! method_exists($client, 'getInfo')) {
            return null;
        }
        if (! $this->isPassiveReadable($client, $id)) {
            return null;
        }

        $handle = $this->readHandles[$id] ?? null;
        $readBytes = null;
        if ($handle !== null && method_exists($handle, 'readFileBytes')) {
            $readBytes = static fn (string $path): string => (string) $handle->readFileBytes($path);
        } elseif ($handle !== null && property_exists($handle, 'files') && is_object($handle->files) && method_exists($handle->files, 'read')) {
            $files = $handle->files;
            $readBytes = static fn (string $path): string => (string) $files->read($path, ['format' => 'bytes', 'requestTimeoutMs' => 10_000]);
        }

        if ($readBytes === null && $this->readHandleStore !== null && method_exists($this->readHandleStore, 'get') && method_exists($client, 'readHandle')) {
            $serialized = $this->readHandleStore->get($id);
            if (is_string($serialized) && $serialized !== '') {
                $restored = $client->readHandle($serialized);
                if (! is_object($restored) || ! property_exists($restored, 'sandboxId') || $restored->sandboxId !== $id || ! method_exists($restored, 'readFile')) {
                    throw new RuntimeException('Passive sandbox handle identity mismatch');
                }
                $readBytes = static fn (string $path): string => (string) $restored->readFile($path);
            }
        }

        if ($readBytes === null) {
            return null;
        }

        return [
            'readFileBytes' => function (string $path) use ($readBytes, $client, $id): string {
                if (! $this->isPassiveReadable($client, $id)) {
                    throw new RuntimeException('Passive sandbox files unavailable');
                }
                try {
                    return $readBytes($path);
                } catch (Throwable $error) {
                    $isFileNotFound = method_exists($client, 'isFileNotFound')
                        ? (bool) $client->isFileNotFound($error)
                        : ($error->getCode() === 404 || str_contains(get_class($error), 'NotFound'));
                    if ($isFileNotFound) {
                        throw new RuntimeException("Sandbox file not found: {$path} (ENOENT)", 404, $error);
                    }
                    throw $error;
                }
            },
        ];
    }

    /**
     * @return array{
     *   id: string,
     *   projectId: ?string,
     *   status: 'running'|'sleeping',
     *   labels: array<string, string>,
     *   createdAt: ?string,
     *   startedAt: ?string,
     *   templateRef: ?string,
     *   volumeName: ?string,
     *   ports: list<mixed>
     * }|null
     */
    public function describe(string $id): ?array
    {
        $client = $this->client();
        if (! method_exists($client, 'getInfo')) {
            throw new RuntimeException('E2B client does not expose getInfo(); cannot describe a sandbox');
        }
        try {
            $info = $client->getInfo($id);
        } catch (Throwable $error) {
            if (self::isNotFound($client, $error)) {
                return null;
            }
            throw $error;
        }
        if (! is_array($info)) {
            return null;
        }

        $metadata = [];
        if (is_array($info['metadata'] ?? null)) {
            foreach ($info['metadata'] as $k => $v) {
                if (is_string($k) && is_scalar($v)) {
                    $metadata[$k] = (string) $v;
                }
            }
        }
        $startedAt = self::toIso($info['startedAt'] ?? null);
        $volumeMounts = is_array($info['volumeMounts'] ?? null) ? $info['volumeMounts'] : [];
        $volumeName = null;
        if (isset($volumeMounts[0]) && is_array($volumeMounts[0]) && is_string($volumeMounts[0]['name'] ?? null)) {
            $volumeName = $volumeMounts[0]['name'];
        }

        return [
            'id' => is_string($info['sandboxId'] ?? null) ? $info['sandboxId'] : $id,
            'projectId' => $metadata['projectId'] ?? null,
            'status' => ($info['state'] ?? null) === 'paused' ? 'sleeping' : 'running',
            'labels' => $metadata,
            'createdAt' => $startedAt,
            'startedAt' => $startedAt,
            'templateRef' => is_string($info['templateId'] ?? null) ? $info['templateId'] : null,
            'volumeName' => $volumeName,
            'ports' => [],
        ];
    }

    /**
     * @return list<E2bSandbox>
     */
    public function list(string $userId = ''): array
    {
        unset($userId);
        $items = $this->liveSandboxes();
        $handles = [];
        foreach ($items as $item) {
            if (($item['state'] ?? null) === 'paused') {
                continue;
            }
            $handle = $this->connectHandle($item['sandboxId'], false);
            if ($handle !== null) {
                $handles[] = $handle;
            }
        }

        return $handles;
    }

    public function destroy(string $id): void
    {
        $client = $this->client();
        if (method_exists($client, 'kill')) {
            $client->kill($id, []);

            return;
        }
        if (! method_exists($client, 'connect')) {
            return;
        }
        try {
            $sbx = $client->connect($id, []);
        } catch (Throwable) {
            return;
        }
        if (is_object($sbx) && method_exists($sbx, 'kill')) {
            $sbx->kill();
        }
    }

    public function createVolume(string $name): void
    {
        $client = $this->client();
        if (! method_exists($client, 'createVolume')) {
            throw new RuntimeException('E2B client does not expose the volume API');
        }
        if ($this->findVolume($name) !== null) {
            return;
        }
        try {
            $client->createVolume($name);
        } catch (Throwable $error) {
            try {
                if (method_exists($client, 'listVolumes')) {
                    $volumes = $client->listVolumes();
                    if (is_array($volumes)) {
                        foreach ($volumes as $v) {
                            if (is_array($v) && ($v['name'] ?? null) === $name) {
                                return;
                            }
                        }
                    }
                }
            } catch (Throwable) {
                // Fall through and rethrow original create error.
            }
            throw $error;
        }
    }

    public function removeVolume(string $name): void
    {
        $client = $this->client();
        if (! method_exists($client, 'destroyVolume')) {
            throw new RuntimeException('E2B client does not expose the volume API');
        }
        $volume = $this->findVolume($name);
        if ($volume === null) {
            return;
        }
        $client->destroyVolume($volume['volumeId']);
    }

    public function volumeExists(string $name): bool
    {
        return $this->findVolume($name) !== null;
    }

    /**
     * @param  array{namePrefix?: string, attached?: bool}  $options
     * @return list<array{name: string, attached: bool, createdAt: null, sizeBytes: null}>
     */
    public function listVolumes(array $options = []): array
    {
        $client = $this->client();
        if (! method_exists($client, 'listVolumes')) {
            throw new RuntimeException('E2B client does not expose the volume API');
        }
        $volumes = $client->listVolumes();
        if (! is_array($volumes)) {
            return [];
        }
        $sandboxes = $this->liveSandboxes();
        $attachedNames = [];
        foreach ($sandboxes as $sbx) {
            foreach (($sbx['volumeMounts'] ?? []) as $mount) {
                $attachedNames[$mount['name']] = true;
            }
        }

        $out = [];
        foreach ($volumes as $v) {
            if (! is_array($v) || ! is_string($v['name'] ?? null)) {
                continue;
            }
            $name = $v['name'];
            if (isset($options['namePrefix']) && ! str_starts_with($name, $options['namePrefix'])) {
                continue;
            }
            $attached = isset($attachedNames[$name]);
            if (array_key_exists('attached', $options) && $options['attached'] !== $attached) {
                continue;
            }
            $out[] = [
                'name' => $name,
                'attached' => $attached,
                'createdAt' => null,
                'sizeBytes' => null,
            ];
        }

        return $out;
    }

    /**
     * @param  array{sandboxId: string, templateId: string, capturePaths?: list<string>, label?: string}  $options
     * @return array{id: string, ref: string, createdAt: string, sizeBytes: null, label?: string, inUse: bool}
     */
    public function commitTemplate(array $options): array
    {
        $client = $this->client();
        if (! method_exists($client, 'createSnapshot')) {
            throw new RuntimeException('E2B client does not expose the snapshot API');
        }
        $capturePaths = $options['capturePaths'] ?? [];
        if ($capturePaths !== [] && method_exists($client, 'getInfo')) {
            $info = $client->getInfo($options['sandboxId']);
            $mounts = is_array($info) && is_array($info['volumeMounts'] ?? null) ? $info['volumeMounts'] : [];
            foreach ($mounts as $mount) {
                if (! is_array($mount) || ! is_string($mount['path'] ?? null) || ! is_string($mount['name'] ?? null)) {
                    continue;
                }
                foreach ($capturePaths as $path) {
                    if ($path === $mount['path'] || str_starts_with($path, $mount['path'].'/')) {
                        throw new RuntimeException(
                            sprintf(
                                'Cannot capture "%s" into an E2B snapshot: it is on the mounted volume "%s", which the snapshot does not image',
                                $path,
                                $mount['name'],
                            ),
                        );
                    }
                }
            }
        }

        $snapshot = $client->createSnapshot($options['sandboxId'], $options['templateId']);
        $ref = is_array($snapshot) && is_string($snapshot['snapshotId'] ?? null) ? $snapshot['snapshotId'] : '';
        $result = [
            'id' => $options['templateId'],
            'ref' => $ref,
            'createdAt' => gmdate('Y-m-d\TH:i:s.000\Z'),
            'sizeBytes' => null,
            'inUse' => true,
        ];
        if (array_key_exists('label', $options)) {
            $result['label'] = $options['label'];
        }

        return $result;
    }

    /**
     * @return array{id: string, ref: string, createdAt: string, sizeBytes: null, inUse: bool}|null
     */
    public function getTemplate(string $templateId): ?array
    {
        $client = $this->client();
        if (! method_exists($client, 'listSnapshots')) {
            throw new RuntimeException('E2B client does not expose the snapshot API');
        }
        $found = $client->listSnapshots(['name' => $templateId, 'limit' => 1]);
        if (! is_array($found) || ! isset($found[0]) || ! is_array($found[0]) || ! is_string($found[0]['snapshotId'] ?? null)) {
            return null;
        }
        $sandboxes = $this->liveSandboxes();
        $inUse = false;
        foreach ($sandboxes as $sbx) {
            if (($sbx['name'] ?? null) === $templateId) {
                $inUse = true;
                break;
            }
        }

        return [
            'id' => $templateId,
            'ref' => $found[0]['snapshotId'],
            'createdAt' => '',
            'sizeBytes' => null,
            'inUse' => $inUse,
        ];
    }

    /**
     * @param  array{idPrefix?: string}  $options
     * @return list<array{id: string, ref: string, createdAt: string, sizeBytes: null, inUse: bool}>
     */
    public function listTemplates(array $options = []): array
    {
        $client = $this->client();
        if (! method_exists($client, 'listSnapshots')) {
            throw new RuntimeException('E2B client does not expose the snapshot API');
        }
        $snapshots = $client->listSnapshots();
        if (! is_array($snapshots)) {
            return [];
        }
        $sandboxes = $this->liveSandboxes();
        $inUseNames = [];
        foreach ($sandboxes as $sbx) {
            if (is_string($sbx['name'] ?? null) && $sbx['name'] !== '') {
                $inUseNames[$sbx['name']] = true;
            }
        }

        $out = [];
        foreach ($snapshots as $snap) {
            if (! is_array($snap) || ! is_string($snap['snapshotId'] ?? null)) {
                continue;
            }
            $names = [];
            if (is_array($snap['names'] ?? null)) {
                foreach ($snap['names'] as $n) {
                    if (is_string($n)) {
                        $names[] = $n;
                    }
                }
            }
            $id = self::bareSnapshotName(['snapshotId' => $snap['snapshotId'], 'names' => $names]);
            if (isset($options['idPrefix']) && ! str_starts_with($id, $options['idPrefix'])) {
                continue;
            }
            $out[] = [
                'id' => $id,
                'ref' => $snap['snapshotId'],
                'createdAt' => '',
                'sizeBytes' => null,
                'inUse' => isset($inUseNames[$id]),
            ];
        }

        return $out;
    }

    public function removeTemplate(string $templateId): void
    {
        $client = $this->client();
        if (! method_exists($client, 'deleteSnapshot')) {
            throw new RuntimeException('E2B client does not expose the snapshot API');
        }
        $template = $this->getTemplate($templateId);
        if ($template === null) {
            return;
        }
        if ($template['inUse']) {
            throw new RuntimeException(
                sprintf('Refusing to delete template "%s": a sandbox is currently running from it', $templateId),
            );
        }
        $client->deleteSnapshot($template['ref']);
    }

    /**
     * @return array{state: 'filtered'|'open'|'inconclusive', detail: string, remediation?: string}
     */
    public function verifyEgress(): array
    {
        try {
            $handle = $this->createSandbox(
                ['projectId' => 'egress-probe-'.(string) ((int) (microtime(true) * 1000)), 'env' => []],
                'kill',
            );
        } catch (Throwable $error) {
            return [
                'state' => 'inconclusive',
                'detail' => 'Could not create a probe sandbox: '.$error->getMessage(),
                'remediation' => 'Check E2B_API_KEY and account capacity.',
            ];
        }

        $verdict = $this->probeEgress($handle);
        $leaked = $this->destroyProbe($handle->id);
        if ($leaked !== null) {
            $verdict['detail'] .= ' '.$leaked;
        }

        return $verdict;
    }

    /**
     * @param  array{
     *   projectId: string,
     *   templateId?: string,
     *   env?: array<string, string>,
     *   labels?: array<string, string>,
     *   volumeName?: string,
     *   volumeMountPath?: string
     * }  $config
     */
    private function createSandbox(array $config, string $onTimeout): E2bSandbox
    {
        $client = $this->client();
        $templateId = $config['templateId'] ?? $this->templateId;
        if (isset($config['volumeName']) && $config['volumeName'] !== '' && (! isset($config['volumeMountPath']) || $config['volumeMountPath'] === '')) {
            throw new RuntimeException(
                sprintf(
                    'E2B requires a volumeMountPath alongside volumeName ("%s"): a volume mounted at the workspace root would shadow the template\'s node_modules',
                    $config['volumeName'],
                ),
            );
        }

        $metadata = array_merge($config['labels'] ?? [], ['projectId' => $config['projectId']]);
        $opts = [
            'timeoutMs' => $this->defaultTimeoutMs,
            'envs' => $config['env'] ?? [],
            'metadata' => $metadata,
            'lifecycle' => $onTimeout === 'kill'
                ? ['onTimeout' => 'kill', 'autoResume' => false]
                : ['onTimeout' => ['action' => 'pause', 'keepMemory' => true], 'autoResume' => false],
        ];
        if (isset($config['volumeName'], $config['volumeMountPath']) && $config['volumeName'] !== '') {
            $opts['volumeMounts'] = [$config['volumeMountPath'] => $config['volumeName']];
        }

        if (! method_exists($client, 'create')) {
            throw new RuntimeException('E2B client does not expose create()');
        }
        $sbx = $client->create($templateId, $opts);
        if (! is_object($sbx)) {
            throw new RuntimeException('E2B client create() did not return a sandbox object');
        }
        $this->rememberReadHandle($sbx);
        $handle = new E2bSandbox($sbx, $client, $this->defaultPreviewPort, $this->defaultTimeoutMs);

        if ($this->defaultAllowOut !== []) {
            try {
                $handle->applyNetwork($this->defaultAllowOut);
            } catch (Throwable $error) {
                try {
                    $this->destroy($handle->id);
                } catch (Throwable $destroyError) {
                    throw new RuntimeException(
                        sprintf(
                            'E2B sandbox %s was created but its egress policy failed to apply, and destroying it failed too — it is orphaned: %s',
                            $handle->id,
                            $destroyError->getMessage(),
                        ),
                        0,
                        $error,
                    );
                }
                throw $error;
            }
        }

        return $handle;
    }

    private function connectHandle(string $id, bool $resetDeadline): ?E2bSandbox
    {
        $client = $this->client();
        if (! method_exists($client, 'connect')) {
            throw new RuntimeException('E2B client does not expose connect()');
        }
        try {
            $sbx = $client->connect($id, $resetDeadline ? ['timeoutMs' => $this->defaultTimeoutMs] : null);
            if (! is_object($sbx)) {
                return null;
            }
            $this->rememberReadHandle($sbx);

            return new E2bSandbox($sbx, $client, $this->defaultPreviewPort, $this->defaultTimeoutMs);
        } catch (Throwable $error) {
            if (self::isNotFound($client, $error)) {
                return null;
            }
            throw $error;
        }
    }

    private function rememberReadHandle(object $sbx): void
    {
        $sandboxId = property_exists($sbx, 'sandboxId') && is_string($sbx->sandboxId) ? $sbx->sandboxId : '';
        if ($sandboxId === '') {
            return;
        }
        $this->readHandles[$sandboxId] = $sbx;
        if ($this->readHandleStore !== null && method_exists($this->readHandleStore, 'set') && method_exists($sbx, 'readDescriptor')) {
            try {
                $this->readHandleStore->set($sandboxId, (string) $sbx->readDescriptor());
            } catch (Throwable) {
                // Live handle remains usable.
            }
        }
    }

    /**
     * @return list<array{sandboxId: string, state?: string, name?: string, volumeMounts?: list<array{name: string, path: string}>}>
     */
    private function liveSandboxes(): array
    {
        $client = $this->client();
        if (! method_exists($client, 'list')) {
            throw new RuntimeException('E2B client does not expose list()');
        }
        $listed = $client->list([]);
        if (! is_array($listed)) {
            throw new RuntimeException('e2b: Sandbox.list() returned an unreadable shape — refusing to answer an empty listing');
        }
        $rows = array_key_exists('sandboxes', $listed) && is_array($listed['sandboxes'])
            ? $listed['sandboxes']
            : $listed;
        $out = [];
        foreach ($rows as $row) {
            if (! is_array($row) || ! is_string($row['sandboxId'] ?? null)) {
                continue;
            }
            $item = ['sandboxId' => $row['sandboxId']];
            if (is_string($row['state'] ?? null)) {
                $item['state'] = $row['state'];
            }
            if (is_string($row['name'] ?? null)) {
                $item['name'] = $row['name'];
            }
            if (is_array($row['volumeMounts'] ?? null)) {
                $mounts = [];
                foreach ($row['volumeMounts'] as $m) {
                    if (is_array($m) && is_string($m['name'] ?? null) && is_string($m['path'] ?? null)) {
                        $mounts[] = ['name' => $m['name'], 'path' => $m['path']];
                    }
                }
                $item['volumeMounts'] = $mounts;
            }
            $out[] = $item;
        }

        return $out;
    }

    /**
     * @return array{name: string, volumeId: string}|null
     */
    private function findVolume(string $name): ?array
    {
        $client = $this->client();
        if (! method_exists($client, 'listVolumes')) {
            throw new RuntimeException('E2B client does not expose the volume API');
        }
        $volumes = $client->listVolumes();
        if (! is_array($volumes)) {
            return null;
        }
        foreach ($volumes as $v) {
            if (is_array($v) && ($v['name'] ?? null) === $name && is_string($v['volumeId'] ?? null)) {
                return ['name' => $name, 'volumeId' => $v['volumeId']];
            }
        }

        return null;
    }

    private function destroyProbe(string $id): ?string
    {
        $lastMessage = 'unknown error';
        for ($attempt = 0; $attempt < 2; $attempt++) {
            try {
                $this->destroy($id);

                return null;
            } catch (Throwable $error) {
                $lastMessage = $error->getMessage();
            }
        }

        return sprintf(
            '(The probe sandbox %s could not be destroyed and is left behind: %s.)',
            $id,
            $lastMessage,
        );
    }

    private function isPassiveReadable(object $client, string $id): bool
    {
        if (! method_exists($client, 'getInfo')) {
            return false;
        }
        $info = $client->getInfo($id);
        if (! is_array($info)) {
            return false;
        }
        $lifecycle = is_array($info['lifecycle'] ?? null) ? $info['lifecycle'] : [];

        return ($info['state'] ?? null) === 'running' && ($lifecycle['autoResume'] ?? null) === false;
    }

    /**
     * @return array{state: 'filtered'|'open'|'inconclusive', detail: string, remediation?: string}
     */
    private function probeEgress(E2bSandbox $handle): array
    {
        $policyError = null;
        try {
            $parts = explode('.', self::EGRESS_PROBE_ALLOW);
            $wildcard = '*.'.implode('.', array_slice($parts, -2));
            $handle->applyNetwork([self::EGRESS_PROBE_ALLOW, $wildcard]);
        } catch (Throwable $error) {
            $policyError = $error;
        }

        try {
            $code = static fn (string $host): string => trim(
                $handle->exec("curl -s -o /dev/null -m 8 -w '%{http_code}' https://{$host}/")['stdout'],
            );
            $verdict = self::classifyEgressProbe([
                'allowed' => $code(self::EGRESS_PROBE_ALLOW),
                'deniedHost' => $code(self::EGRESS_PROBE_DENY),
                'deniedIp' => $code('1.1.1.1'),
            ]);
            if ($policyError !== null && $verdict['state'] !== 'open') {
                return [
                    'state' => 'inconclusive',
                    'detail' => 'Egress probe ran, but its deny-by-default policy could not be applied, so the observation cannot be attributed to one: '.$policyError->getMessage(),
                    'remediation' => 'Check the E2B account/SDK supports network policy (updateNetwork), then re-probe.',
                ];
            }

            return $verdict;
        } catch (Throwable $error) {
            return [
                'state' => 'inconclusive',
                'detail' => 'Egress probe could not run: '.$error->getMessage(),
            ];
        }
    }

    private function client(): object
    {
        if ($this->clientOverride !== null) {
            return $this->clientOverride;
        }
        if ($this->apiKey === '') {
            throw new RuntimeException('E2B provider requires an API key (config.apiKey or E2B_API_KEY)');
        }
        if ($this->defaultClientCache === null) {
            $http = $this->http ?? new Client([
                'base_uri' => $this->apiBaseUrl,
                'http_errors' => false,
            ]);
            $this->defaultClientCache = new E2bHttpClient($http, $this->apiKey);
        }

        return $this->defaultClientCache;
    }

    private static function isNotFound(object $client, Throwable $error): bool
    {
        if (method_exists($client, 'isNotFound') && $client->isNotFound($error) === true) {
            return true;
        }
        if ($error->getCode() === 404) {
            return true;
        }

        return str_contains(get_class($error), 'SandboxNotFoundError');
    }

    private static function toIso(mixed $value): ?string
    {
        if (! is_string($value) || $value === '') {
            return null;
        }
        $ts = strtotime($value);
        if ($ts === false) {
            return null;
        }

        return gmdate('Y-m-d\TH:i:s.000\Z', $ts);
    }
}

/**
 * Lightweight Guzzle-backed fallback client for E2B REST API calls when no SDK client override is injected.
 *
 * @internal
 */
final class E2bHttpClient
{
    public function __construct(
        private readonly ClientInterface $http,
        private readonly string $apiKey,
    ) {}

    /**
     * @param  array<string, mixed>|null  $opts
     */
    public function create(string $templateId, ?array $opts = null): object
    {
        $payload = array_merge($opts ?? [], ['templateID' => $templateId]);
        $data = $this->request('POST', '/sandboxes', $payload);
        $sandboxId = is_array($data) && is_string($data['sandboxID'] ?? $data['sandboxId'] ?? null)
            ? (string) ($data['sandboxID'] ?? $data['sandboxId'])
            : '';

        return $this->makeHandle($sandboxId);
    }

    /**
     * @param  array<string, mixed>|null  $opts
     */
    public function connect(string $sandboxId, ?array $opts = null): object
    {
        $this->request('POST', "/v2/sandboxes/{$sandboxId}/connect", $opts ?? []);

        return $this->makeHandle($sandboxId);
    }

    /**
     * @param  array<string, mixed>|null  $opts
     * @return list<array<string, mixed>>
     */
    public function list(?array $opts = null): array
    {
        unset($opts);
        $data = $this->request('GET', '/sandboxes');

        return is_array($data) ? array_values($data) : [];
    }

    /**
     * @param  array<string, mixed>|null  $opts
     */
    public function kill(string $sandboxId, ?array $opts = null): bool
    {
        unset($opts);
        $this->request('DELETE', "/sandboxes/{$sandboxId}");

        return true;
    }

    /**
     * @return array<string, mixed>
     */
    public function getInfo(string $sandboxId): array
    {
        $data = $this->request('GET', "/sandboxes/{$sandboxId}");

        return is_array($data) ? $data : [];
    }

    public function isNotFound(Throwable $error): bool
    {
        return $error->getCode() === 404;
    }

    /**
     * @param  array<string, mixed>|null  $body
     */
    private function request(string $method, string $path, ?array $body = null): mixed
    {
        $options = ['headers' => ['X-API-Key' => $this->apiKey]];
        if ($body !== null) {
            $options['headers']['Content-Type'] = 'application/json';
            $options['body'] = json_encode($body, JSON_THROW_ON_ERROR);
        }
        try {
            $response = $this->http->request($method, $path, $options);
        } catch (GuzzleException $e) {
            throw new RuntimeException($e->getMessage(), 0, $e);
        }
        $status = $response->getStatusCode();
        $text = (string) $response->getBody();
        if ($status >= 400) {
            throw new RuntimeException("E2B API {$method} {$path}: {$status} {$text}", $status);
        }
        if ($text === '') {
            return null;
        }
        $decoded = json_decode($text, true);

        return json_last_error() === JSON_ERROR_NONE ? $decoded : $text;
    }

    private function makeHandle(string $sandboxId): object
    {
        $http = $this->http;
        $apiKey = $this->apiKey;

        return new class($sandboxId, $http, $apiKey)
        {
            public function __construct(
                public readonly string $sandboxId,
                private readonly ClientInterface $http,
                private readonly string $apiKey,
            ) {}

            public function getHost(int $port): string
            {
                return "{$port}-{$this->sandboxId}.e2b.app";
            }

            public function setTimeout(int $ms): void
            {
                $this->http->request('POST', "/sandboxes/{$this->sandboxId}/timeout", [
                    'headers' => ['X-API-Key' => $this->apiKey, 'Content-Type' => 'application/json'],
                    'body' => json_encode(['timeout' => (int) ceil($ms / 1000)], JSON_THROW_ON_ERROR),
                ]);
            }

            public function pause(): bool
            {
                $res = $this->http->request('POST', "/sandboxes/{$this->sandboxId}/pause", [
                    'headers' => ['X-API-Key' => $this->apiKey],
                ]);

                return $res->getStatusCode() !== 409;
            }

            public function kill(): bool
            {
                $this->http->request('DELETE', "/sandboxes/{$this->sandboxId}", [
                    'headers' => ['X-API-Key' => $this->apiKey],
                ]);

                return true;
            }
        };
    }
}
