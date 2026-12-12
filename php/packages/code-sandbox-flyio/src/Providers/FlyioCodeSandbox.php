<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use GuzzleHttp\ClientInterface;
use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use RuntimeException;
use Throwable;

final class FlyioCodeSandbox
{
    public const string DEFAULT_IMAGE = 'registry.fly.io/molecule-sandbox:latest';

    public const string DEFAULT_REGION = 'iad';

    public const string DEFAULT_APP_PREFIX = 'mol-sandbox';

    public const string DEFAULT_METADATA_PREFIX = 'molecule-sandbox';

    public const int DEFAULT_PREVIEW_PORT = 5173;

    public const string WORKSPACE_PATH = '/workspace';

    public const int DEFAULT_VOLUME_GB = 10;

    public const int FLY_EXEC_MAX_TIMEOUT_SECONDS = 60;

    public const int DIRECT_EXEC_BUDGET_SECONDS = 55;

    public const int LAUNCH_WAIT_SECONDS = 20;

    public const int MAX_CAPTURED_OUTPUT_BYTES = 5 * 1024 * 1024;

    public const int FLY_EXEC_MAX_ARG_BYTES = 15_000;

    public const int INDETERMINATE_EXIT_CODE = -1;

    public const string FLYCAST_SUFFIX = '.flycast';

    public const string PRIVATE_ROUTES_METADATA_SUFFIX = 'privateRoutes';

    public const string DEFAULT_PRIVATE_IP_TYPE = 'private_v6';

    public const string DEFAULT_EGRESS_POLICY_NAME = 'molecule-sandbox-egress';

    public const int EGRESS_PROBE_EXIT_REACHED = 9;

    public const int EGRESS_PROBE_EXIT_BLOCKED = 0;

    public const string DEFAULT_EGRESS_PROBE_TARGETS = '1.1.1.1:443,[2606:4700:4700::1111]:443';

    public const string DEFAULT_TEMPLATE_PREFIX = 'molecule-sandbox-templates';

    public const string DEFAULT_TEMPLATE_REGION = 'auto';

    public const int MAX_PRESIGN_EXPIRY_SECONDS = 7 * 24 * 60 * 60;

    public const int MAX_ARCHIVE_BYTES = 5 * 1024 * 1024 * 1024;

    public const int DEFAULT_TRANSFER_TIMEOUT_MS = 900_000;

    public const int DEFAULT_PRESIGN_EXPIRY_SECONDS = 3600;

    public const int LEASE_GRACE_MS = 120_000;

    public const int EXIT_ARCHIVE_TOO_LARGE = 90;

    public const int EXIT_SETUID_SURVIVED = 91;

    public const int EXIT_TAR_FAILED = 92;

    public const string TAR_CHANGED_MARKER = 'MOL_TAR_FILES_CHANGED';

    private const string ENV_NAME_PATTERN = '/^[A-Za-z_][A-Za-z0-9_]*$/';

    private const string APP_NAME_PATTERN = '/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/';

    private const string VALID_TEMPLATE_ID = '/^[A-Za-z0-9_][A-Za-z0-9._-]{0,110}$/';

    private const string FLY_EXEC_REJECTION = 'Rejection([';

    private const string WORK_DIR = '/tmp/.mol-exec';

    private const string LAUNCH_DONE_MARKER = 'mol-exec-done';

    private const int CONTROL_EXEC_TIMEOUT_SECONDS = 30;

    private const int SCRIPT_SPILL_CHUNK_BASE64 = 12_000;

    private const int COLLECT_CHUNK_BYTES = 128 * 1024;

    private const int MIN_COLLECT_CHUNK_BYTES = 16 * 1024;

    private const int COLLECT_ATTEMPTS = 4;

    private const int MAX_WAIT_SECONDS = 60;

    private const int DEFAULT_START_TIMEOUT_SECONDS = 180;

    private const int LIST_PAGE_SIZE = 200;

    private const int LIST_MAX_PAGES = 50;

    private const int EXEC_PRECONDITION_ATTEMPTS = 4;

    /** @var list<int> */
    private const array EXEC_PRECONDITION_BACKOFF_MS = [1000, 3000, 7000];

    public readonly string $name;

    public readonly bool $supportsRegionalEgressReconciliation;

    /** @var array{longLived: bool, routable: bool} */
    public readonly array $hostingCapabilities;

    public readonly string $defaultIdleAction;

    /** @var array<string, mixed> */
    private array $config;

    private FlyApiClient $client;

    private string $metadataPrefix;

    private ?object $store;

    private ?Bonds $bonds;

    public bool $warnedNoFileWatch = false;

    /**
     * @param  array<string, mixed>  $config
     */
    public function __construct(
        array $config = [],
        ?FlyApiClient $client = null,
        ?object $store = null,
        ?ClientInterface $http = null,
        ?Bonds $bonds = null,
    ) {
        $this->name = 'flyio';
        $this->supportsRegionalEgressReconciliation = true;
        $this->hostingCapabilities = ['longLived' => true, 'routable' => true];
        $this->config = $config;
        $this->defaultIdleAction = is_string($config['autostop'] ?? null) ? $config['autostop'] : 'off';
        $this->metadataPrefix = is_string($config['metadataPrefix'] ?? null) ? $config['metadataPrefix'] : self::DEFAULT_METADATA_PREFIX;
        $this->store = $store;
        $this->bonds = $bonds;

        if ($client !== null) {
            $this->client = $client;
        } else {
            $apiUrl = is_string($config['apiUrl'] ?? null) ? $config['apiUrl'] : null;
            if ($apiUrl === null) {
                $envHost = getenv('FLY_API_HOSTNAME');
                $apiUrl = is_string($envHost) && $envHost !== '' ? $envHost : null;
            }
            $clientOpts = [
                'token' => function (): ?string {
                    if (is_string($this->config['apiToken'] ?? null) && $this->config['apiToken'] !== '') {
                        return $this->config['apiToken'];
                    }
                    $t1 = getenv('FLY_API_TOKEN');
                    if (is_string($t1) && $t1 !== '') {
                        return $t1;
                    }
                    $t2 = getenv('FLY_ACCESS_TOKEN');

                    return is_string($t2) && $t2 !== '' ? $t2 : null;
                },
                'baseUrl' => FlyApiClient::normalizeApiUrl($apiUrl),
            ];
            if (is_int($config['requestTimeoutMs'] ?? null)) {
                $clientOpts['timeoutMs'] = $config['requestTimeoutMs'];
            }
            if (($config['sleep'] ?? null) instanceof Closure) {
                $clientOpts['sleep'] = $config['sleep'];
            }
            $this->client = new FlyApiClient($clientOpts, $http, $bonds);
        }
    }

    // -------------------------------------------------------------------------
    // IDs, naming, state mapping
    // -------------------------------------------------------------------------

    public static function toSandboxId(string $app, string $machineId): string
    {
        return "{$app}:{$machineId}";
    }

    /**
     * @return array{app: string, machineId: string}
     */
    public static function parseSandboxId(string $id): array
    {
        $index = strpos($id, ':');
        if ($index === false || $index <= 0 || $index === strlen($id) - 1) {
            throw new RuntimeException(
                sprintf(
                    'Invalid Fly sandbox id "%s" — expected "<app>:<machineId>". Fly Machine ids are only unique within an app, so a bare Machine id cannot be addressed.',
                    $id,
                ),
            );
        }

        return [
            'app' => substr($id, 0, $index),
            'machineId' => substr($id, $index + 1),
        ];
    }

    /**
     * @return array{prefix: string, hashedPrefix: string, searchPrefixes: list<string>}
     */
    public static function appNameNamespace(string $prefix): array
    {
        $safePrefix = self::sanitizeAppNamePart($prefix);
        if ($safePrefix === '') {
            $safePrefix = 'mol-sandbox';
        }
        $hashedPrefix = rtrim(substr($safePrefix, 0, 42), '-');
        $searchPrefixes = array_values(array_unique(["{$safePrefix}-", "{$hashedPrefix}-"]));

        return [
            'prefix' => $safePrefix,
            'hashedPrefix' => $hashedPrefix,
            'searchPrefixes' => $searchPrefixes,
        ];
    }

    public static function appNameForProject(string $prefix, string $projectId): string
    {
        $namespace = self::appNameNamespace($prefix);
        $safeProject = self::sanitizeAppNamePart($projectId);
        if ($safeProject === '') {
            throw new RuntimeException(
                sprintf('Cannot derive a Fly app name from projectId "%s" — no DNS-safe characters.', $projectId),
            );
        }
        $readable = $namespace['prefix'].'-'.$safeProject;
        if (strlen($readable) <= 63) {
            return $readable;
        }
        $digest = substr(hash('sha256', "{$prefix}\0{$projectId}"), 0, 20);

        return $namespace['hashedPrefix'].'-'.$digest;
    }

    public function projectAppName(string $projectId): string
    {
        return self::appNameForProject($this->appPrefix(), $projectId);
    }

    public static function mapMachineState(string $state): string
    {
        return match ($state) {
            'started' => 'running',
            'suspended', 'suspending' => 'sleeping',
            'creating', 'starting', 'restarting', 'updating', 'replacing', 'migrated' => 'creating',
            default => 'stopped',
        };
    }

    public static function isFailedState(string $state): bool
    {
        return $state === 'failed' || $state === 'launch_failed';
    }

    // -------------------------------------------------------------------------
    // Shell & env helpers
    // -------------------------------------------------------------------------

    public static function shellQuote(string $value): string
    {
        return "'".str_replace("'", "'\\''", $value)."'";
    }

    /**
     * @param  array<string, string>|null  $env
     * @return list<string>
     */
    public static function renderEnvExports(?array $env): array
    {
        if ($env === null || $env === []) {
            return [];
        }
        $lines = [];
        foreach ($env as $name => $value) {
            if (preg_match(self::ENV_NAME_PATTERN, $name) !== 1) {
                throw new RuntimeException(
                    sprintf('Invalid environment variable name "%s" — must match [A-Za-z_][A-Za-z0-9_]*.', $name),
                );
            }
            $lines[] = 'export '.$name.'='.self::shellQuote($value);
        }

        return $lines;
    }

    // -------------------------------------------------------------------------
    // Exec helpers
    // -------------------------------------------------------------------------

    /**
     * @param  array{stdout?: string, stderr?: string, exit_code?: int, exit_signal?: int}  $response
     * @return array{stdout: string, stderr: string, exitCode: int}
     */
    public static function toExecResult(array $response): array
    {
        $stdout = $response['stdout'] ?? '';
        $stderr = $response['stderr'] ?? '';
        if (str_contains($stderr, self::FLY_EXEC_REJECTION) || str_contains($stdout, self::FLY_EXEC_REJECTION)) {
            return ['stdout' => $stdout, 'stderr' => $stderr, 'exitCode' => self::INDETERMINATE_EXIT_CODE];
        }
        if (array_key_exists('exit_code', $response)) {
            $exitCode = $response['exit_code'];
        } elseif (isset($response['exit_signal']) && $response['exit_signal'] > 0) {
            $exitCode = 128 + $response['exit_signal'];
        } else {
            $exitCode = self::INDETERMINATE_EXIT_CODE;
        }

        return ['stdout' => $stdout, 'stderr' => $stderr, 'exitCode' => $exitCode];
    }

    /**
     * @param  array{cwd?: string, env?: array<string, string>, timeout?: int}|null  $opts
     */
    public static function buildScript(string $command, ?array $opts, string $defaultCwd): string
    {
        $cwd = $opts['cwd'] ?? $defaultCwd;
        $lines = array_merge(
            ['cd '.self::shellQuote($cwd).' || exit 127'],
            self::renderEnvExports($opts['env'] ?? null),
            [$command],
        );

        return implode("\n", $lines);
    }

    public static function isMachineWarmingUp(?string $state): bool
    {
        return $state === 'started' || $state === 'starting' || $state === 'replacing';
    }

    public static function isTransientExecPrecondition(Throwable $error, ?string $machineState = null): bool
    {
        if (! ($error instanceof FlyApiError) || $error->status !== 412) {
            return false;
        }
        if (preg_match('/exec request failed/i', $error->body) === 1) {
            return true;
        }

        return preg_match('/machine not running/i', $error->body) === 1 && self::isMachineWarmingUp($machineState);
    }

    /**
     * @param  Closure(list<string>, int): array{stdout?: string, stderr?: string, exit_code?: int, exit_signal?: int}  $rawExec
     * @param  array{cwd?: string, env?: array<string, string>, timeout?: int}|null  $opts
     * @return array{stdout: string, stderr: string, exitCode: int}
     */
    public static function execCommand(
        Closure $rawExec,
        string $command,
        ?array $opts,
        string $defaultCwd,
        ?Closure $sleep = null,
    ): array {
        $budgetMs = $opts['timeout'] ?? 600_000;
        $script = self::buildScript($command, $opts, $defaultCwd);

        if ($budgetMs <= self::DIRECT_EXEC_BUDGET_SECONDS * 1000) {
            $seconds = max(1, min((int) ceil($budgetMs / 1000), self::FLY_EXEC_MAX_TIMEOUT_SECONDS));
            if (strlen($script) > self::FLY_EXEC_MAX_ARG_BYTES) {
                $path = self::WORK_DIR.'/direct-'.bin2hex(random_bytes(8)).'.sh';
                self::writeScriptChunked($rawExec, $path, $script);

                return self::toExecResult($rawExec(['sh', '-c', "sh {$path}; ec=\$?; rm -f {$path}; exit \$ec"], $seconds));
            }

            return self::toExecResult($rawExec(['sh', '-c', $script], $seconds));
        }

        return self::execDetached($rawExec, $script, $budgetMs, $sleep);
    }

    // -------------------------------------------------------------------------
    // Flycast helpers
    // -------------------------------------------------------------------------

    public static function flycastHost(string $app): string
    {
        return $app.self::FLYCAST_SUFFIX;
    }

    /**
     * @return list<array{app: string, port: int}>|null
     */
    public static function parsePrivateServices(?string $raw): ?array
    {
        $entries = array_values(array_filter(array_map('trim', explode(',', $raw ?? '')), static fn (string $s): bool => $s !== ''));
        if ($entries === []) {
            return null;
        }
        $services = [];
        foreach ($entries as $entry) {
            $index = strrpos($entry, ':');
            $app = ($index !== false && $index > 0) ? substr($entry, 0, $index) : '';
            $portStr = $index !== false ? substr($entry, $index + 1) : '';
            $port = ctype_digit($portStr) ? (int) $portStr : -1;
            if (preg_match(self::APP_NAME_PATTERN, $app) !== 1 || strlen($app) > 63 || $port < 1 || $port > 65535) {
                throw new RuntimeException(
                    sprintf(
                        'Invalid Fly private service "%s" — expected "<fly-app>:<port>", e.g. "molecule-pg-tenant:5432". The app is the Fly app a Flycast address is allocated on; the port is the one a sandbox dials it at.',
                        $entry,
                    ),
                );
            }
            $exists = false;
            foreach ($services as $s) {
                if ($s['app'] === $app && $s['port'] === $port) {
                    $exists = true;
                    break;
                }
            }
            if (! $exists) {
                $services[] = ['app' => $app, 'port' => $port];
            }
        }

        return $services;
    }

    /**
     * @param  list<array{protocol: 'tcp'|'udp', port: int}>|null  $ports
     * @param  list<array{app: string, port: int}>|null  $services
     * @return list<array{protocol: 'tcp'|'udp', port: int}>|null
     */
    public static function mergeEgressPorts(?array $ports, ?array $services): ?array
    {
        if ($ports === null) {
            return null;
        }
        if ($services === null || $services === []) {
            return $ports;
        }
        $merged = $ports;
        foreach ($services as $service) {
            $found = false;
            foreach ($merged as $p) {
                if ($p['protocol'] === 'tcp' && $p['port'] === $service['port']) {
                    $found = true;
                    break;
                }
            }
            if (! $found) {
                $merged[] = ['protocol' => 'tcp', 'port' => $service['port']];
            }
        }

        return $merged;
    }

    /**
     * @param  array<string, string>  $routes
     */
    public static function encodePrivateRoutes(array $routes): string
    {
        $parts = [];
        foreach ($routes as $app => $ip) {
            $parts[] = "{$app}={$ip}";
        }

        return implode(',', $parts);
    }

    /**
     * @return array<string, string>
     */
    public static function decodePrivateRoutes(?string $raw): array
    {
        $routes = [];
        foreach (explode(',', $raw ?? '') as $entry) {
            $index = strpos($entry, '=');
            if ($index === false || $index <= 0) {
                continue;
            }
            $app = trim(substr($entry, 0, $index));
            $ip = trim(substr($entry, $index + 1));
            if ($app !== '' && $ip !== '') {
                $routes[$app] = $ip;
            }
        }

        return $routes;
    }

    /**
     * @param  array<string, string>|null  $env
     * @param  list<array{app: string, port: int}>|null  $services
     */
    public static function assertPrivateRoutesForEnv(?array $env, ?array $services): void
    {
        if ($env === null || $env === []) {
            return;
        }
        $declared = $services ?? [];
        foreach ($env as $key => $value) {
            if (! str_contains(strtolower($value), self::FLYCAST_SUFFIX)) {
                continue;
            }
            $parts = parse_url($value);
            if (! is_array($parts) || ! isset($parts['scheme'], $parts['host'])) {
                continue;
            }
            $host = strtolower($parts['host']);
            if (! str_ends_with($host, self::FLYCAST_SUFFIX)) {
                continue;
            }
            $app = substr($host, 0, -strlen(self::FLYCAST_SUFFIX));
            if ($app === '') {
                continue;
            }
            $port = isset($parts['port']) ? (int) $parts['port'] : null;

            $forApp = array_values(array_filter($declared, static fn (array $s): bool => $s['app'] === $app));
            if ($forApp === []) {
                throw new RuntimeException(
                    sprintf(
                        '%s points at "%s", but "%s" is not a declared Fly private service, so no Flycast address is allocated into this project\'s 6PN and the name will not resolve inside the sandbox. Add "%s:<port>" to FLY_SANDBOX_PRIVATE_SERVICES (or config.privateServices).',
                        $key,
                        self::flycastHost($app),
                        $app,
                        $app,
                    ),
                );
            }
            if ($port !== null) {
                $matchesPort = false;
                $declaredPorts = [];
                foreach ($forApp as $s) {
                    $declaredPorts[] = (string) $s['port'];
                    if ($s['port'] === $port) {
                        $matchesPort = true;
                    }
                }
                if (! $matchesPort) {
                    throw new RuntimeException(
                        sprintf(
                            '%s dials "%s" on port %d, but the declared Fly private service for "%s" is on port %s. The sandbox egress policy allows the declared port, so the connection would be dropped. Make the two match.',
                            $key,
                            self::flycastHost($app),
                            $port,
                            $app,
                            implode(', ', $declaredPorts),
                        ),
                    );
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // Egress helpers
    // -------------------------------------------------------------------------

    /**
     * @param  array{host: string, port: int}  $target
     */
    public static function formatEgressProbeTarget(array $target): string
    {
        $host = str_contains($target['host'], ':') ? '['.$target['host'].']' : $target['host'];

        return "{$host}:{$target['port']}";
    }

    /**
     * @param  string|list<string>|null  $raw
     * @return list<array{host: string, port: int}>
     */
    public static function parseEgressProbeTargets(string|array|null $raw): array
    {
        $entries = is_array($raw) ? $raw : explode(',', $raw ?? '');
        $targets = [];
        foreach ($entries as $entry) {
            $trimmed = trim($entry);
            $index = strrpos($trimmed, ':');
            if ($index === false || $index <= 0) {
                continue;
            }
            $host = substr($trimmed, 0, $index);
            $portStr = substr($trimmed, $index + 1);
            if (! ctype_digit($portStr)) {
                continue;
            }
            $port = (int) $portStr;
            if ($port < 1 || $port > 65535) {
                continue;
            }
            if (preg_match('/^\d{1,3}(\.\d{1,3}){3}$/', $host) === 1) {
                $targets[] = ['host' => $host, 'port' => $port];
            } elseif (preg_match('/^\[[0-9a-fA-F:]+\]$/', $host) === 1) {
                $targets[] = ['host' => substr($host, 1, -1), 'port' => $port];
            }
        }

        return $targets;
    }

    /**
     * @return list<array{protocol: 'tcp'|'udp', port: int}>|null
     */
    public static function parseEgressAllowedPorts(?string $raw): ?array
    {
        $entries = array_values(array_filter(array_map('trim', explode(',', $raw ?? '')), static fn (string $s): bool => $s !== ''));
        if ($entries === []) {
            return null;
        }
        $ports = [];
        foreach ($entries as $entry) {
            if (str_contains($entry, ':')) {
                [$left, $right] = explode(':', $entry, 2);
            } else {
                $left = 'tcp';
                $right = $entry;
            }
            $protocol = strtolower($left);
            $port = ctype_digit($right) ? (int) $right : -1;
            if (($protocol !== 'tcp' && $protocol !== 'udp') || $port < 1 || $port > 65535) {
                throw new RuntimeException(
                    sprintf('Invalid Fly egress port "%s" — expected "tcp:443", "udp:53" or a bare port number.', $entry),
                );
            }
            $ports[] = ['protocol' => $protocol, 'port' => $port];
        }

        return $ports;
    }

    /**
     * @param  list<array{host: string, port: int}>  $targets
     */
    public static function buildEgressProbeCommand(array $targets, int $timeoutMs): string
    {
        $json = json_encode($targets, JSON_THROW_ON_ERROR);
        $script = "const net=require('net');const ts={$json};"
            .'if(!ts.length)process.exit(1);'
            .'let open=0,left=ts.length;'
            .'const done=()=>{if(--left===0)process.exit(open>0?'.self::EGRESS_PROBE_EXIT_REACHED.':'.self::EGRESS_PROBE_EXIT_BLOCKED.')};'
            .'for(const t of ts){const s=net.connect({host:t.host,port:t.port});'
            ."s.setTimeout({$timeoutMs});"
            ."s.on('connect',()=>{open++;s.destroy();done()});"
            ."s.on('timeout',()=>{s.destroy();done()});"
            ."s.on('error',()=>done())}";

        return 'node -e '.self::shellQuote($script);
    }

    /**
     * @param  list<array{protocol: 'tcp'|'udp', port: int}>|null  $policyPorts
     */
    public static function describePublicReach(?array $policyPorts): string
    {
        $reachable = array_values(array_filter(
            $policyPorts ?? [],
            static fn (array $p): bool => $p['protocol'] !== 'udp' || $p['port'] !== 53,
        ));
        if ($reachable === []) {
            return '';
        }

        return sprintf(
            'Every allowed port is open to EVERY host, not only to the private service it exists for — a Fly network policy matches protocol and port with no destination field of any kind — so code in this app can still reach an arbitrary public host on %s. Route what must be filtered by host through an egress proxy on one of those ports.',
            self::formatPorts($reachable),
        );
    }

    /**
     * @param  list<array{protocol: 'tcp'|'udp', port: int}>|null  $applied
     * @param  list<array{protocol: 'tcp'|'udp', port: int}>|null  $intended
     * @return list<array{protocol: 'tcp'|'udp', port: int}>
     */
    public static function unexpectedPolicyPorts(?array $applied, ?array $intended): array
    {
        if ($applied === null) {
            return [];
        }
        $wanted = $intended ?? [];
        $unexpected = [];
        foreach ($applied as $port) {
            $matched = false;
            foreach ($wanted as $own) {
                if ($own['protocol'] === $port['protocol'] && $own['port'] === $port['port']) {
                    $matched = true;
                    break;
                }
            }
            if (! $matched) {
                $unexpected[] = $port;
            }
        }

        return $unexpected;
    }

    /**
     * @param  array{
     *   app: string,
     *   targets: list<array{host: string, port: int}>,
     *   policyPorts?: list<array{protocol: 'tcp'|'udp', port: int}>|null,
     *   appliedPolicyPorts?: list<array{protocol: 'tcp'|'udp', port: int}>|null
     * }  $context
     * @return array{state: 'filtered'|'open'|'inconclusive', detail: string, remediation?: string}
     */
    public static function verdictForProbeExit(int $exitCode, array $context): array
    {
        $targets = implode(', ', array_map([self::class, 'formatEgressProbeTarget'], $context['targets']));
        $policyPorts = $context['policyPorts'] ?? null;
        $appliedPolicyPorts = $context['appliedPolicyPorts'] ?? null;
        $policy = $policyPorts === null
            ? 'no Fly network policy applied by this provider'
            : 'a Fly network policy allowing egress on '.self::formatPorts($policyPorts);
        $reach = self::describePublicReach($appliedPolicyPorts ?? $policyPorts);

        $unexpected = self::unexpectedPolicyPorts($appliedPolicyPorts, $policyPorts);
        if ($unexpected !== []) {
            return [
                'state' => 'open',
                'detail' => trim(
                    sprintf(
                        'The Fly network policy in force on app "%s" allows %s, which this provider never configured (it applies %s). %s',
                        $context['app'],
                        self::formatPorts($unexpected),
                        $policy,
                        self::describePublicReach($appliedPolicyPorts),
                    ),
                ),
                'remediation' => sprintf(
                    'Something outside this provider widened the policy. Inspect it with `GET /v1/apps/%s/network_policies`, remove the rule that does not belong, and restart the Machines — Fly applies a policy at boot, so an already-running Machine keeps the wider one until it is recreated.',
                    $context['app'],
                ),
            ];
        }

        if ($exitCode === self::EGRESS_PROBE_EXIT_REACHED) {
            return [
                'state' => 'open',
                'detail' => sprintf(
                    'A Machine in Fly app "%s" (%s) opened a raw TCP connection to %s — sandbox egress is NOT filtered.',
                    $context['app'],
                    $policy,
                    $targets,
                ),
                'remediation' => $policyPorts !== null
                    ? 'The policy that is in force still permits the probe’s ports. A Fly network policy matches protocol and port ONLY — it has no host or CIDR matching — so it cannot be a host allowlist. Allow only the port of an egress proxy you control and route sandbox traffic through it. See https://fly.io/docs/machines/guides-examples/network-policies/.'
                    : 'Set config.egressAllowedPorts (or FLY_SANDBOX_EGRESS_ALLOWED_PORTS, e.g. "tcp:3128,udp:53") so this provider applies a Fly network policy to every sandbox app. Fly drops everything else in that direction once one egress rule exists. See https://fly.io/docs/machines/guides-examples/network-policies/.',
            ];
        }

        if ($exitCode === self::EGRESS_PROBE_EXIT_BLOCKED) {
            return [
                'state' => 'filtered',
                'detail' => sprintf(
                    'Raw TCP connects to %s from a Machine in Fly app "%s" (%s) were refused or timed out.%s',
                    $targets,
                    $context['app'],
                    $policy,
                    $reach !== '' ? " {$reach}" : '',
                ),
            ];
        }

        return [
            'state' => 'inconclusive',
            'detail' => sprintf(
                'The egress probe in Fly app "%s" exited %d, which is neither %d (every attempt blocked) nor %d (a target was reached) — it did not complete its connection attempts, so nothing was observed about egress.',
                $context['app'],
                $exitCode,
                self::EGRESS_PROBE_EXIT_BLOCKED,
                self::EGRESS_PROBE_EXIT_REACHED,
            ),
            'remediation' => 'Check that the probe image can run `node -e` (override it with config.egressProbeImage), and that the Fly API token may create Machines in the probe app.',
        ];
    }

    public static function extractPolicyId(mixed $response, string $name): ?string
    {
        $entry = self::findPolicy($response, $name);

        return ($entry !== null && is_string($entry['id'] ?? null) && $entry['id'] !== '') ? $entry['id'] : null;
    }

    /**
     * @return list<array{protocol: 'tcp'|'udp', port: int}>|null
     */
    public static function extractPolicyPorts(mixed $response, string $name): ?array
    {
        $entry = self::findPolicy($response, $name);
        if ($entry === null || ! is_array($entry['rules'] ?? null)) {
            return null;
        }
        $ports = [];
        foreach ($entry['rules'] as $rule) {
            if (! is_array($rule) || ($rule['direction'] ?? null) !== 'egress' || ! is_array($rule['ports'] ?? null)) {
                continue;
            }
            foreach ($rule['ports'] as $port) {
                if (! is_array($port)) {
                    continue;
                }
                $protocol = $port['protocol'] ?? null;
                $value = $port['port'] ?? null;
                if (($protocol !== 'tcp' && $protocol !== 'udp') || ! is_int($value)) {
                    continue;
                }
                $seen = false;
                foreach ($ports as $p) {
                    if ($p['protocol'] === $protocol && $p['port'] === $value) {
                        $seen = true;
                        break;
                    }
                }
                if (! $seen) {
                    $ports[] = ['protocol' => $protocol, 'port' => $value];
                }
            }
        }

        return $ports;
    }

    // -------------------------------------------------------------------------
    // Template helpers
    // -------------------------------------------------------------------------

    public static function assertTemplateId(string $templateId): void
    {
        if (preg_match(self::VALID_TEMPLATE_ID, $templateId) !== 1) {
            throw new RuntimeException(
                sprintf(
                    'Invalid template id "%s": must match %s so it can be used verbatim as an object-storage key segment. Ids are rejected rather than sanitized, because sanitizing would let two distinct ids collide onto one template.',
                    substr($templateId, 0, 32),
                    self::VALID_TEMPLATE_ID,
                ),
            );
        }
    }

    public static function assertCapturePath(string $path): void
    {
        if (! str_starts_with($path, '/') || str_contains($path, '..') || preg_match('/[\0\n\r*?[\]]/', $path) === 1) {
            throw new RuntimeException(
                sprintf(
                    'Invalid capture path "%s": must be an absolute path with no ".." segment and no glob characters.',
                    substr($path, 0, 64),
                ),
            );
        }
    }

    public static function archiveMember(string $path): string
    {
        return trim($path, '/');
    }

    public static function manifestKey(string $prefix, string $templateId): string
    {
        return rtrim($prefix, '/')."/{$templateId}/manifest.json";
    }

    public static function archiveKey(string $prefix, string $templateId): string
    {
        return rtrim($prefix, '/')."/{$templateId}/archive.tar.gz";
    }

    public static function leaseKey(string $prefix, string $templateId, string $leaseId): string
    {
        return rtrim($prefix, '/')."/{$templateId}/leases/{$leaseId}";
    }

    public static function templateRef(string $bucket, string $prefix, string $templateId): string
    {
        return "s3://{$bucket}/".self::archiveKey($prefix, $templateId);
    }

    /**
     * @param  list<string>  $paths
     */
    public static function buildCaptureCommand(array $paths, string $url, int $maxBytes): string
    {
        $members = implode(' ', array_map(static fn (string $p): string => self::shellQuote(self::archiveMember($p)), $paths));

        return implode("\n", [
            'set -e',
            'archive=$(mktemp /tmp/mol-template-capture-XXXXXX.tar.gz)',
            "tar -C / --numeric-owner --owner=0 --group=0 --mode='a-s' --exclude='node_modules' -czf \"\$archive\" {$members} || tar_rc=\$?",
            'if [ "${tar_rc:-0}" -eq 1 ]; then echo '.self::shellQuote(self::TAR_CHANGED_MARKER).' >&2; fi',
            'if [ "${tar_rc:-0}" -gt 1 ]; then rm -f "$archive"; exit '.self::EXIT_TAR_FAILED.'; fi',
            'bytes=$(wc -c < "$archive")',
            'if [ "$bytes" -gt '.$maxBytes.' ]; then rm -f "$archive"; echo "archive is $bytes bytes, over the '.$maxBytes.' byte limit" >&2; exit '.self::EXIT_ARCHIVE_TOO_LARGE.'; fi',
            'curl --fail-with-body -sS --retry 3 --retry-connrefused --upload-file "$archive" '.self::shellQuote($url),
            'rm -f "$archive"',
            'printf %s "$bytes"',
        ]);
    }

    /**
     * @param  list<string>  $paths
     */
    public static function buildRestoreCommand(array $paths, string $url): string
    {
        $members = implode(' ', array_map(static fn (string $p): string => self::shellQuote(self::archiveMember($p)), $paths));
        $roots = implode(' ', array_map([self::class, 'shellQuote'], $paths));

        return implode("\n", [
            'set -e',
            'umask 022',
            'archive=$(mktemp /tmp/mol-template-restore-XXXXXX.tar.gz)',
            'curl --fail-with-body -sS --retry 3 --retry-connrefused -o "$archive" '.self::shellQuote($url),
            "tar -C / --no-same-owner --no-same-permissions -xzf \"\$archive\" {$members}",
            'rm -f "$archive"',
            "find {$roots} -xdev -type f -perm /6000 -exec chmod a-s {} + 2>/dev/null || true",
            "leftover=\$(find {$roots} -xdev -type f -perm /6000 -print 2>/dev/null | head -n 1 || true)",
            'if [ -n "$leftover" ]; then echo "setuid/setgid survived restore: $leftover" >&2; exit '.self::EXIT_SETUID_SURVIVED.'; fi',
        ]);
    }

    /**
     * @param  list<array{key: string, size: int, lastModified: ?string}>  $leases
     */
    public static function hasLiveLease(array $leases, int $ttlMs, int $nowMs): bool
    {
        foreach ($leases as $lease) {
            if ($lease['lastModified'] === null || $lease['lastModified'] === '') {
                return true;
            }
            $at = strtotime($lease['lastModified']);
            if ($at === false) {
                return true;
            }
            if ($nowMs - ($at * 1000) < $ttlMs) {
                return true;
            }
        }

        return false;
    }

    // -------------------------------------------------------------------------
    // SandboxProvider lifecycle methods
    // -------------------------------------------------------------------------

    /**
     * @param  array{
     *   projectId: string,
     *   image?: string,
     *   templateId?: string,
     *   region?: string,
     *   env?: array<string, string>,
     *   selfDeliveredEnv?: array<string, string>,
     *   labels?: array<string, string>,
     *   volumeName?: string,
     *   volumeMountPath?: string,
     *   idleAction?: string,
     *   restartPolicy?: string,
     *   command?: list<string>,
     *   resources?: array{cpu?: int, cpuKind?: string, memoryMB?: int, diskMB?: int}
     * }  $config
     */
    public function create(array $config): FlyioSandbox
    {
        $manifest = null;
        if (isset($config['templateId']) && $config['templateId'] !== '') {
            $found = $this->readTemplate($config['templateId']);
            if ($found === null) {
                throw new RuntimeException(
                    sprintf(
                        'Cannot create a sandbox from template "%s": it does not exist. Commit it first with commitTemplate().',
                        $config['templateId'],
                    ),
                );
            }
            $manifest = $found['manifest'];
        }

        $createRegion = $this->region($config['region'] ?? null);
        $combinedEnv = array_merge($config['env'] ?? [], $config['selfDeliveredEnv'] ?? []);
        self::assertPrivateRoutesForEnv($combinedEnv, $this->privateServices($createRegion));

        $app = $this->resolveApp($config['projectId']);
        $createAttemptId = sprintf(
            '%s-%s-%s-%s-%s',
            bin2hex(random_bytes(4)),
            bin2hex(random_bytes(2)),
            bin2hex(random_bytes(2)),
            bin2hex(random_bytes(2)),
            bin2hex(random_bytes(6)),
        );

        $ensured = $this->ensureApp($app, ['createRegion' => $createRegion]);
        $privateRoutes = $ensured['routes'];

        $metadata = [
            "{$this->metadataPrefix}.projectId" => $config['projectId'],
            "{$this->metadataPrefix}.managed" => 'true',
            "{$this->metadataPrefix}.createAttempt" => $createAttemptId,
        ];
        if ($privateRoutes !== []) {
            $metadata["{$this->metadataPrefix}.".self::PRIVATE_ROUTES_METADATA_SUFFIX] = self::encodePrivateRoutes($privateRoutes);
        }
        if (isset($config['templateId']) && $config['templateId'] !== '') {
            $metadata["{$this->metadataPrefix}.templateId"] = $config['templateId'];
        }
        foreach (($config['labels'] ?? []) as $k => $v) {
            if (array_key_exists($k, $metadata)) {
                continue;
            }
            $metadata[$k] = (string) $v;
        }

        $resources = $config['resources'] ?? [];
        $envImage = getenv('FLY_SANDBOX_IMAGE');
        $image = $config['image']
            ?? (is_string($this->config['baseImage'] ?? null) ? $this->config['baseImage'] : null)
            ?? (is_string($envImage) && $envImage !== '' ? $envImage : self::DEFAULT_IMAGE);

        $machineConfig = [
            'image' => $image,
            'metadata' => $metadata,
            'guest' => [
                'cpus' => $resources['cpu'] ?? (is_int($this->config['defaultCpu'] ?? null) ? $this->config['defaultCpu'] : 1),
                'cpu_kind' => $resources['cpuKind'] ?? (is_string($this->config['defaultCpuKind'] ?? null) ? $this->config['defaultCpuKind'] : 'shared'),
                'memory_mb' => $resources['memoryMB'] ?? (is_int($this->config['defaultMemoryMB'] ?? null) ? $this->config['defaultMemoryMB'] : 1024),
            ],
            'restart' => ['policy' => $config['restartPolicy'] ?? 'no'],
            'auto_destroy' => false,
        ];
        if (isset($config['env'])) {
            $machineConfig['env'] = $config['env'];
        }
        if (isset($config['command']) && $config['command'] !== []) {
            $machineConfig['init'] = ['exec' => $config['command']];
        }

        if (isset($config['volumeName']) && $config['volumeName'] !== '') {
            $metadata["{$this->metadataPrefix}.volumeName"] = $config['volumeName'];
            $machineConfig['metadata'] = $metadata;
            $volumeSizeGB = isset($resources['diskMB'])
                ? max(1, (int) ceil($resources['diskMB'] / 1024))
                : (is_int($this->config['defaultVolumeGB'] ?? null) ? $this->config['defaultVolumeGB'] : self::DEFAULT_VOLUME_GB);
            $vol = $this->client->request("/apps/{$app}/volumes", [
                'method' => 'POST',
                'body' => [
                    'name' => self::sanitizeVolumeName($config['volumeName']),
                    'region' => $createRegion,
                    'size_gb' => $volumeSizeGB,
                ],
            ]);
            if (is_array($vol) && is_string($vol['id'] ?? null)) {
                $machineConfig['mounts'] = [[
                    'volume' => $vol['id'],
                    'path' => $config['volumeMountPath'] ?? self::WORKSPACE_PATH,
                ]];
            }
        }

        $service = $this->previewService($config['idleAction'] ?? $this->defaultIdleAction);
        if ($service !== null) {
            $machineConfig['services'] = [$service];
        }

        $machine = $this->client->request("/apps/{$app}/machines", [
            'method' => 'POST',
            'body' => [
                'name' => $createAttemptId,
                'region' => $createRegion,
                'config' => $machineConfig,
            ],
            'attempts' => 6,
            'retryStatuses' => [400, 404, 412],
            'retryWhen' => static function (FlyApiError $error): bool {
                if ($error->status === 400) {
                    return preg_match('/volume not found/i', $error->body) === 1;
                }
                if ($error->status !== 412) {
                    return true;
                }

                return preg_match('/volume already claimed by machine|volume_placement_capacity/i', $error->body) === 1;
            },
        ]);

        if (! is_array($machine) || ! is_string($machine['id'] ?? null) || $machine['id'] === '') {
            throw new RuntimeException(sprintf('Fly Machine creation in app "%s" returned no Machine id.', $app));
        }

        $machineId = $machine['id'];
        if ($manifest !== null) {
            $this->restoreTemplate($app, $machineId, $manifest['id'], $manifest);

            return new FlyioSandbox($this, $app, $machineId, 'running');
        }

        $this->waitForStarted($app, $machineId);

        return new FlyioSandbox($this, $app, $machineId, 'running');
    }

    public function get(string $id): ?FlyioSandbox
    {
        try {
            $parsed = self::parseSandboxId($id);
        } catch (Throwable $error) {
            $this->log('warning', 'Cannot get Fly sandbox — malformed sandbox id', ['id' => $id, 'error' => $error->getMessage()]);

            return null;
        }

        try {
            $machine = $this->client->request("/apps/{$parsed['app']}/machines/{$parsed['machineId']}", [
                'nullOn' => [404],
                'requireJson' => true,
            ]);
            if (! is_array($machine)) {
                return null;
            }
            $state = is_string($machine['state'] ?? null) ? $machine['state'] : 'created';
            if ($state === 'destroyed') {
                return null;
            }
            $machineId = is_string($machine['id'] ?? null) ? $machine['id'] : $parsed['machineId'];

            return new FlyioSandbox($this, $parsed['app'], $machineId, self::mapMachineState($state));
        } catch (Throwable $error) {
            throw new RuntimeException(
                sprintf(
                    'Cannot read Fly sandbox "%s": the Fly API lookup failed, so whether it exists is UNKNOWN — the Machine may still be running. This is not an absence answer; retry or surface the error rather than treating the sandbox as gone.',
                    $id,
                ),
                0,
                $error,
            );
        }
    }

    /**
     * @return list<FlyioSandbox>
     */
    public function list(string $userId = ''): array
    {
        unset($userId);
        $managedKey = "{$this->metadataPrefix}.managed";

        if (! $this->appPerProject()) {
            $app = $this->resolveApp('unused');
            $machines = $this->client->request("/apps/{$app}/machines", ['nullOn' => [404]]);
            $out = [];
            foreach (is_array($machines) ? $machines : [] as $machine) {
                if (! is_array($machine) || ! is_string($machine['id'] ?? null)) {
                    continue;
                }
                $meta = is_array($machine['config']['metadata'] ?? null) ? $machine['config']['metadata'] : [];
                if (($meta[$managedKey] ?? null) !== 'true') {
                    continue;
                }
                $state = is_string($machine['state'] ?? null) ? $machine['state'] : 'created';
                $out[] = new FlyioSandbox($this, $app, $machine['id'], self::mapMachineState($state));
            }

            return $out;
        }

        $sandboxes = [];
        $cursor = null;
        for ($page = 0; $page < self::LIST_MAX_PAGES; $page++) {
            $params = ['limit' => (string) self::LIST_PAGE_SIZE];
            if ($cursor !== null) {
                $params['cursor'] = $cursor;
            }
            $response = $this->client->request('/orgs/'.$this->orgSlug().'/machines?'.http_build_query($params));
            $machines = is_array($response) && is_array($response['machines'] ?? null) ? $response['machines'] : [];
            foreach ($machines as $machine) {
                if (! is_array($machine) || ! is_string($machine['id'] ?? null) || ! is_string($machine['app_name'] ?? null)) {
                    continue;
                }
                $meta = is_array($machine['config']['metadata'] ?? null) ? $machine['config']['metadata'] : [];
                if (($meta[$managedKey] ?? null) !== 'true') {
                    continue;
                }
                $state = is_string($machine['state'] ?? null) ? $machine['state'] : 'created';
                $sandboxes[] = new FlyioSandbox($this, $machine['app_name'], $machine['id'], self::mapMachineState($state));
            }
            $nextCursor = is_array($response) && is_string($response['next_cursor'] ?? null) && $response['next_cursor'] !== ''
                ? $response['next_cursor']
                : null;
            if ($nextCursor === null) {
                break;
            }
            $cursor = $nextCursor;
        }

        return $sandboxes;
    }

    /**
     * @param  array{labels?: array<string, string>, projectId?: string, statuses?: list<string>}  $query
     * @return list<array{
     *   id: string,
     *   projectId: ?string,
     *   status: string,
     *   labels: array<string, string>,
     *   createdAt: ?string,
     *   startedAt: ?string,
     *   templateRef: ?string,
     *   volumeName: ?string,
     *   ports: list<mixed>
     * }>
     */
    public function find(array $query = []): array
    {
        $managedKey = "{$this->metadataPrefix}.managed";
        $projectIdKey = "{$this->metadataPrefix}.projectId";
        $volumeNameKey = "{$this->metadataPrefix}.volumeName";
        $templateIdKey = "{$this->metadataPrefix}.templateId";

        $apps = $this->appsToEnumerate();
        $descriptors = [];

        foreach ($apps as $app) {
            try {
                $machines = $this->client->request("/apps/{$app}/machines", [
                    'nullOn' => [404],
                    'requireJson' => true,
                ]);
            } catch (Throwable $error) {
                throw new RuntimeException(
                    sprintf(
                        'Cannot enumerate Fly sandboxes: listing Machines in app "%s" failed. Refusing to report a partial result — a caller reconciling against it would treat every unseen sandbox as gone.',
                        $app,
                    ),
                    0,
                    $error,
                );
            }

            foreach (is_array($machines) ? $machines : [] as $machine) {
                if (! is_array($machine) || ! is_string($machine['id'] ?? null)) {
                    continue;
                }
                $rawMeta = is_array($machine['config']['metadata'] ?? null) ? $machine['config']['metadata'] : [];
                $meta = [];
                foreach ($rawMeta as $k => $v) {
                    if (is_string($k) && is_scalar($v)) {
                        $meta[$k] = (string) $v;
                    }
                }
                if (($meta[$managedKey] ?? null) !== 'true') {
                    continue;
                }
                $state = is_string($machine['state'] ?? null) ? $machine['state'] : 'created';
                $status = self::mapMachineState($state);
                $projectId = $meta[$projectIdKey] ?? null;

                if (isset($query['projectId']) && $projectId !== $query['projectId']) {
                    continue;
                }
                if (isset($query['statuses']) && $query['statuses'] !== [] && ! in_array($status, $query['statuses'], true)) {
                    continue;
                }
                if (isset($query['labels'])) {
                    $matches = true;
                    foreach ($query['labels'] as $lk => $lv) {
                        if (($meta[$lk] ?? null) !== $lv) {
                            $matches = false;
                            break;
                        }
                    }
                    if (! $matches) {
                        continue;
                    }
                }

                $descriptors[] = [
                    'id' => self::toSandboxId($app, $machine['id']),
                    'projectId' => $projectId,
                    'status' => $status,
                    'labels' => $meta,
                    'createdAt' => is_string($machine['created_at'] ?? null) ? $machine['created_at'] : null,
                    'startedAt' => self::firstStartedAt($machine),
                    'templateRef' => $meta[$templateIdKey] ?? (is_string($machine['config']['image'] ?? null) ? $machine['config']['image'] : null),
                    'volumeName' => $meta[$volumeNameKey] ?? null,
                    'ports' => [],
                ];
            }
        }

        return $descriptors;
    }

    public function destroy(string $id): void
    {
        $parsed = self::parseSandboxId($id);
        $app = $parsed['app'];
        $machineId = $parsed['machineId'];

        $volumeIds = [];
        $privateRoutes = [];
        try {
            $machine = $this->client->request("/apps/{$app}/machines/{$machineId}", ['nullOn' => [404]]);
            if (is_array($machine)) {
                $rawRoutes = is_string($machine['config']['metadata']["{$this->metadataPrefix}.".self::PRIVATE_ROUTES_METADATA_SUFFIX] ?? null)
                    ? $machine['config']['metadata']["{$this->metadataPrefix}.".self::PRIVATE_ROUTES_METADATA_SUFFIX]
                    : null;
                $privateRoutes = self::decodePrivateRoutes($rawRoutes);
                if (! $this->appPerProject() && is_array($machine['config']['mounts'] ?? null)) {
                    foreach ($machine['config']['mounts'] as $mount) {
                        if (is_array($mount) && is_string($mount['volume'] ?? null) && $mount['volume'] !== '') {
                            $volumeIds[] = $mount['volume'];
                        }
                    }
                }
            }
        } catch (Throwable $error) {
            $this->log('warning', 'Could not read the Fly Machine before destroy — its volumes and any private (Flycast) addresses it recorded will not be cleaned up', [
                'id' => $id,
                'error' => $error->getMessage(),
            ]);
        }

        try {
            $this->client->request("/apps/{$app}/machines/{$machineId}?force=true", [
                'method' => 'DELETE',
                'nullOn' => [404],
            ]);
        } catch (Throwable $error) {
            $status = $error instanceof FlyApiError ? "HTTP {$error->status}" : 'no HTTP status';
            throw new RuntimeException("Fly sandbox destroy failed at the machine delete for {$id} ({$status}): {$error->getMessage()}", 0, $error);
        }

        if ($this->appPerProject()) {
            $appError = null;
            try {
                $remaining = $this->client->request("/apps/{$app}/machines", ['nullOn' => [404]]);
                if (is_array($remaining) && $remaining !== []) {
                    throw new RuntimeException(sprintf('Refusing to delete Fly app "%s" while a Machine remains', $app));
                }
                if ($remaining !== null) {
                    $this->client->request("/apps/{$app}", ['method' => 'DELETE', 'nullOn' => [404]]);
                }
            } catch (Throwable $error) {
                $appError = $error;
                $this->log('error', 'Failed to delete Fly sandbox app — its volumes and 6PN network may leak', ['app' => $app, 'error' => $error->getMessage()]);
            }

            $this->releasePrivateRoutes($privateRoutes, $this->networkFor($app));
            if ($appError !== null) {
                $status = $appError instanceof FlyApiError ? "HTTP {$appError->status}" : 'no HTTP status';
                throw new RuntimeException("Fly sandbox destroy failed at the app delete for {$id} ({$status}): {$appError->getMessage()}", 0, $appError);
            }

            return;
        }

        foreach ($volumeIds as $volumeId) {
            try {
                $this->client->request("/apps/{$app}/volumes/{$volumeId}", ['method' => 'DELETE', 'nullOn' => [404]]);
            } catch (Throwable $error) {
                $this->log('warning', 'Failed to remove Fly volume', ['app' => $app, 'volumeId' => $volumeId, 'error' => $error->getMessage()]);
            }
        }
        $this->releasePrivateRoutes($privateRoutes, $this->networkFor($app));
    }

    /**
     * @param  array{command: list<string>, idleAction: string}  $options
     */
    public function activate(string $id, array $options): void
    {
        if ($options['command'] === []) {
            throw new RuntimeException('A sandbox activation needs a startup command');
        }
        $parsed = self::parseSandboxId($id);
        $status = $this->applyIdleAction($parsed['app'], $parsed['machineId'], $options['idleAction'], $options['command']);
        if ($status !== 'running') {
            $this->startMachine($parsed['app'], $parsed['machineId']);
        }
    }

    /**
     * @return list<array{protocol: 'tcp'|'udp', port: int}>|null
     */
    public function reconcileEgressPolicy(string $app, ?string $recordedRegion = null): ?array
    {
        $region = $this->region($recordedRegion);
        $ports = $this->egressAllowedPorts($region);
        if ($ports === null) {
            return null;
        }
        $this->applyEgressPolicy($app, $region);

        return $ports;
    }

    /**
     * @param  array{sandboxId: string, templateId: string, capturePaths?: list<string>, label?: string}  $options
     * @return array{id: string, ref: string, createdAt: string, sizeBytes: ?int, label?: string, inUse: bool}
     */
    public function commitTemplate(array $options): array
    {
        self::assertTemplateId($options['templateId']);
        $store = $this->requireStore();
        $capturePaths = $options['capturePaths'] ?? [];
        if ($capturePaths === []) {
            throw new RuntimeException(
                'commitTemplate on Fly requires capturePaths: the template IS the archive of those paths, so committing none would store an empty template that later boots successfully into an empty workspace. Pass the project root, e.g. ["/workspace"].',
            );
        }
        foreach ($capturePaths as $path) {
            self::assertCapturePath($path);
        }

        $parsed = self::parseSandboxId($options['sandboxId']);
        $this->startMachine($parsed['app'], $parsed['machineId']);

        $prefix = $this->storePrefix($store);
        $key = self::archiveKey($prefix, $options['templateId']);
        if (! method_exists($store, 'presignPut') || ! method_exists($store, 'head') || ! method_exists($store, 'putText')) {
            throw new RuntimeException('Template store is missing required methods (presignPut/head/putText)');
        }
        $url = (string) $store->presignPut($key, $this->presignExpirySeconds());

        try {
            $result = self::execCommand(
                $this->rawExec($parsed['app'], $parsed['machineId']),
                self::buildCaptureCommand($capturePaths, $url, $this->maxArchiveBytes()),
                ['cwd' => '/', 'timeout' => $this->transferTimeoutMs()],
                '/',
                $this->client->sleep,
            );
        } catch (Throwable $error) {
            $this->discardStoreKeys($store, [$key]);
            throw $error;
        }

        if (str_contains($result['stderr'], self::TAR_CHANGED_MARKER)) {
            $this->log('warning', 'Files changed while the Fly sandbox template was being archived', ['templateId' => $options['templateId']]);
        }

        if ($result['exitCode'] !== 0) {
            $this->discardStoreKeys($store, [$key]);
            $output = substr($result['stderr'], 0, 500) ?: substr($result['stdout'], 0, 500);
            throw new RuntimeException(
                sprintf('Capturing template "%s" failed inside the sandbox (exit %d): %s', $options['templateId'], $result['exitCode'], $output),
            );
        }

        $stored = $store->head($key);
        if (! is_array($stored)) {
            throw new RuntimeException(
                sprintf('Template "%s" reported a successful capture but no archive is in the store. Check that the sandbox can reach the storage endpoint — an egress policy that does not allow it will block the upload.', $options['templateId']),
            );
        }

        $manifest = [
            'schema' => 1,
            'id' => $options['templateId'],
            'capturePaths' => $capturePaths,
            'createdAt' => gmdate('Y-m-d\TH:i:s.000\Z'),
            'sizeBytes' => is_int($stored['size'] ?? null) ? $stored['size'] : 0,
        ];
        if (isset($options['label']) && $options['label'] !== '') {
            $manifest['label'] = $options['label'];
        }

        try {
            $store->putText(
                self::manifestKey($prefix, $options['templateId']),
                json_encode($manifest, JSON_THROW_ON_ERROR),
                'application/json',
            );
        } catch (Throwable $error) {
            $this->discardStoreKeys($store, [$key]);
            throw $error;
        }

        $tpl = $this->getTemplate($options['templateId']);
        if ($tpl === null) {
            throw new RuntimeException(sprintf('Template "%s" was written but cannot be read back.', $options['templateId']));
        }

        return $tpl;
    }

    /**
     * @return array{id: string, ref: string, createdAt: string, sizeBytes: ?int, label?: string, inUse: bool}|null
     */
    public function getTemplate(string $templateId): ?array
    {
        $found = $this->readTemplate($templateId);

        return $found !== null ? $found['template'] : null;
    }

    /**
     * @param  array{idPrefix?: string}  $options
     * @return list<array{id: string, ref: string, createdAt: string, sizeBytes: ?int, label?: string, inUse: bool}>
     */
    public function listTemplates(array $options = []): array
    {
        $store = $this->requireStore();
        if (! method_exists($store, 'list') || ! method_exists($store, 'getText')) {
            throw new RuntimeException('Template store is missing required methods (list/getText)');
        }
        $prefix = $this->storePrefix($store);
        $listed = $store->list("{$prefix}/");
        $grouped = self::groupStoreObjects($prefix, is_array($listed) ? $listed : []);
        $nowMs = (int) floor(microtime(true) * 1000);
        $ttlMs = $this->transferTimeoutMs() + self::LEASE_GRACE_MS;

        $templates = [];
        foreach ($grouped as $id => $entry) {
            if (isset($options['idPrefix']) && ! str_starts_with($id, $options['idPrefix'])) {
                continue;
            }
            if ($entry['manifest'] === null || $entry['archive'] === null) {
                continue;
            }
            if (preg_match(self::VALID_TEMPLATE_ID, $id) !== 1) {
                continue;
            }
            $body = $store->getText(self::manifestKey($prefix, $id));
            if (! is_string($body)) {
                continue;
            }
            $manifest = $this->parseManifest($body, $id);
            if ($manifest === null) {
                continue;
            }
            $templates[] = $this->toTemplate(
                $this->storeBucket($store),
                $prefix,
                $manifest,
                $entry['archive'],
                self::hasLiveLease($entry['leases'], $ttlMs, $nowMs),
            );
        }

        return $templates;
    }

    public function removeTemplate(string $templateId): void
    {
        self::assertTemplateId($templateId);
        $store = $this->requireStore();
        if (! method_exists($store, 'list') || ! method_exists($store, 'remove')) {
            throw new RuntimeException('Template store is missing required methods (list/remove)');
        }
        $prefix = $this->storePrefix($store);
        $objects = $store->list("{$prefix}/{$templateId}/");
        if (! is_array($objects) || $objects === []) {
            return;
        }
        $grouped = self::groupStoreObjects($prefix, $objects);
        $entry = $grouped[$templateId] ?? null;
        $ttlMs = $this->transferTimeoutMs() + self::LEASE_GRACE_MS;
        $nowMs = (int) floor(microtime(true) * 1000);
        if ($entry !== null && self::hasLiveLease($entry['leases'], $ttlMs, $nowMs)) {
            throw new RuntimeException(
                sprintf('Refusing to remove template "%s": a sandbox is restoring from it right now, and removing it would fail that boot.', $templateId),
            );
        }
        $keys = [];
        foreach ($objects as $obj) {
            if (is_array($obj) && is_string($obj['key'] ?? null)) {
                $keys[] = $obj['key'];
            }
        }
        if ($keys !== []) {
            $store->remove($keys);
        }
    }

    /**
     * @return array{state: 'filtered'|'open'|'inconclusive', detail: string, remediation?: string}
     */
    public function verifyEgress(): array
    {
        $rawTargets = $this->config['egressProbeTargets'] ?? null;
        if ($rawTargets === null) {
            $envTargets = getenv('SANDBOX_EGRESS_PROBE_TARGETS');
            $rawTargets = is_string($envTargets) && $envTargets !== '' ? $envTargets : self::DEFAULT_EGRESS_PROBE_TARGETS;
        }
        $normalizedTargets = null;
        if (is_string($rawTargets)) {
            $normalizedTargets = $rawTargets;
        } elseif (is_array($rawTargets)) {
            $normalizedTargets = [];
            foreach ($rawTargets as $entry) {
                if (is_string($entry)) {
                    $normalizedTargets[] = $entry;
                }
            }
        }
        $targets = self::parseEgressProbeTargets($normalizedTargets);
        if ($targets === []) {
            return [
                'state' => 'inconclusive',
                'detail' => 'No valid literal ip:port egress probe targets are configured.',
                'remediation' => 'Set SANDBOX_EGRESS_PROBE_TARGETS (or config.egressProbeTargets) to comma-separated literal ip:port values — hostnames are rejected, and IPv6 literals must be bracketed.',
            ];
        }

        $configuredTimeout = is_int($this->config['egressProbeTimeoutMs'] ?? null)
            ? $this->config['egressProbeTimeoutMs']
            : (is_string($envT = getenv('SANDBOX_EGRESS_PROBE_TIMEOUT_MS')) && ctype_digit(trim($envT)) ? (int) trim($envT) : 3000);
        $timeoutMs = min(15_000, max(500, $configuredTimeout));

        $app = null;
        $machineId = null;
        $ownsProbeApp = false;
        try {
            $policyPorts = $this->egressAllowedPorts();
            for ($attempt = 0; $attempt < 5; $attempt++) {
                $app = $this->resolveApp('egress-probe-'.bin2hex(random_bytes(6)));
                $ensured = $this->ensureApp($app, [
                    'privateRoutes' => false,
                    'requireCreated' => $this->appPerProject(),
                ]);
                $ownsProbeApp = $ensured['created'];
                if (! $this->appPerProject() || $ownsProbeApp) {
                    break;
                }
            }
            if ($this->appPerProject() && ! $ownsProbeApp) {
                throw new RuntimeException('Could not allocate a fresh Fly egress probe app name');
            }

            $machineId = $this->createProbeMachine($app);
            $this->waitForStarted($app, $machineId);

            $seconds = min(self::MAX_WAIT_SECONDS, max(1, (int) ceil($timeoutMs / 1000) + 10));
            $execRes = self::toExecResult(
                ($this->rawExec($app, $machineId))(['sh', '-c', self::buildEgressProbeCommand($targets, $timeoutMs)], $seconds),
            );
            $appliedPolicyPorts = $this->readAppliedPolicyPorts($app);

            return self::verdictForProbeExit($execRes['exitCode'], [
                'app' => $app,
                'targets' => $targets,
                'policyPorts' => $policyPorts,
                'appliedPolicyPorts' => $appliedPolicyPorts,
            ]);
        } catch (Throwable $error) {
            return [
                'state' => 'inconclusive',
                'detail' => 'The Fly egress probe could not run: '.$error->getMessage(),
                'remediation' => 'Check that FLY_API_TOKEN can create apps and Machines in the organization, and that the probe image is pullable by Fly and contains `node` and `sleep`.',
            ];
        } finally {
            if ($app !== null && $machineId !== null) {
                try {
                    $this->client->request("/apps/{$app}/machines/{$machineId}?force=true", ['method' => 'DELETE', 'nullOn' => [404]]);
                } catch (Throwable) {
                    // Best-effort probe cleanup.
                }
            }
            if ($app !== null && $ownsProbeApp) {
                try {
                    $this->client->request("/apps/{$app}", ['method' => 'DELETE', 'nullOn' => [404]]);
                } catch (Throwable) {
                    // Best-effort probe cleanup.
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // Internal helpers exposed to FlyioSandbox
    // -------------------------------------------------------------------------

    /**
     * @internal
     */
    public function client(): FlyApiClient
    {
        return $this->client;
    }

    /**
     * @internal
     */
    public function startMachine(string $app, string $machineId): void
    {
        try {
            $this->client->request("/apps/{$app}/machines/{$machineId}/start", ['method' => 'POST']);
        } catch (Throwable $error) {
            $machine = null;
            try {
                $res = $this->client->request("/apps/{$app}/machines/{$machineId}", ['nullOn' => [404]]);
                if (is_array($res)) {
                    $machine = $res;
                }
            } catch (Throwable) {
                // Keep null.
            }
            if (($machine['state'] ?? null) === 'started') {
                return;
            }
            if (($machine['state'] ?? null) !== 'starting') {
                throw $error;
            }
        }
        $this->waitForStarted($app, $machineId);
    }

    /**
     * @internal
     *
     * @param  list<string>|null  $command
     */
    public function applyIdleAction(string $app, string $machineId, string $action, ?array $command = null): string
    {
        $machine = $this->client->request("/apps/{$app}/machines/{$machineId}", ['nullOn' => [404]]);
        if (! is_array($machine) || ! is_array($machine['config'] ?? null)) {
            throw new RuntimeException(
                sprintf('Cannot change the idle policy of Fly Machine %s: its config could not be read, so the Machine is left exactly as it is.', $machineId),
            );
        }
        $cfg = $machine['config'];
        $services = is_array($cfg['services'] ?? null) ? $cfg['services'] : null;
        $samePolicy = true;
        if ($services !== null && $services !== []) {
            foreach ($services as $svc) {
                if (is_array($svc) && ($svc['autostop'] ?? 'off') !== $action) {
                    $samePolicy = false;
                    break;
                }
            }
        }
        $existingExec = is_array($cfg['init'] ?? null) && is_array($cfg['init']['exec'] ?? null) ? $cfg['init']['exec'] : null;
        $sameCommand = $command === null || json_encode($existingExec) === json_encode($command);
        $state = is_string($machine['state'] ?? null) ? $machine['state'] : 'created';
        if ($samePolicy && $sameCommand) {
            return self::mapMachineState($state);
        }

        if ($services !== null) {
            $updatedServices = [];
            foreach ($services as $svc) {
                if (is_array($svc)) {
                    $svc['autostop'] = $action;
                    $updatedServices[] = $svc;
                }
            }
            $cfg['services'] = $updatedServices;
        }
        if ($command !== null) {
            $init = is_array($cfg['init'] ?? null) ? $cfg['init'] : [];
            unset($init['entrypoint'], $init['cmd']);
            $init['exec'] = $command;
            $cfg['init'] = $init;
        }

        $wasRunning = $state === 'started' || $state === 'starting';
        $body = ['config' => $cfg];
        if (is_string($machine['name'] ?? null) && $machine['name'] !== '') {
            $body['name'] = $machine['name'];
        }
        if (is_string($machine['region'] ?? null) && $machine['region'] !== '') {
            $body['region'] = $machine['region'];
        }
        if (! $wasRunning) {
            $body['skip_launch'] = true;
        }
        $this->client->request("/apps/{$app}/machines/{$machineId}", ['method' => 'POST', 'body' => $body]);
        if ($wasRunning) {
            $this->waitForStarted($app, $machineId);

            return 'running';
        }

        return self::mapMachineState($state);
    }

    /**
     * @internal
     *
     * @return Closure(list<string>, int): array{stdout?: string, stderr?: string, exit_code?: int, exit_signal?: int}
     */
    public function rawExec(string $app, string $machineId): Closure
    {
        return function (array $command, int $timeoutSeconds) use ($app, $machineId): array {
            $deadline = microtime(true) + 60.0;
            for ($attempt = 1; ; $attempt++) {
                try {
                    $response = $this->client->request("/apps/{$app}/machines/{$machineId}/exec", [
                        'method' => 'POST',
                        'body' => ['command' => $command, 'timeout' => $timeoutSeconds],
                        'timeoutMs' => ($timeoutSeconds + 15) * 1000,
                        'retryStatuses' => [404],
                    ]);
                    if (! is_array($response)) {
                        return [];
                    }
                    $out = [];
                    if (is_string($response['stdout'] ?? null)) {
                        $out['stdout'] = $response['stdout'];
                    }
                    if (is_string($response['stderr'] ?? null)) {
                        $out['stderr'] = $response['stderr'];
                    }
                    if (is_int($response['exit_code'] ?? null)) {
                        $out['exit_code'] = $response['exit_code'];
                    }
                    if (is_int($response['exit_signal'] ?? null)) {
                        $out['exit_signal'] = $response['exit_signal'];
                    }

                    return $out;
                } catch (Throwable $error) {
                    $state = ($error instanceof FlyApiError && $error->status === 412)
                        ? $this->readMachineState($app, $machineId)
                        : null;
                    if (! self::isTransientExecPrecondition($error, $state)) {
                        throw $this->withMachineState($error, $machineId, $state);
                    }
                    if ($attempt >= self::EXEC_PRECONDITION_ATTEMPTS || microtime(true) >= $deadline) {
                        throw $this->withMachineState($error, $machineId, $state);
                    }
                    if ($state !== 'started') {
                        try {
                            $this->waitForStarted($app, $machineId);
                        } catch (Throwable) {
                            // Retry exec anyway.
                        }
                    }
                    $idx = min(max($attempt - 1, 0), count(self::EXEC_PRECONDITION_BACKOFF_MS) - 1);
                    ($this->client->sleep)(self::EXEC_PRECONDITION_BACKOFF_MS[$idx]);
                }
            }
        };
    }

    /**
     * @internal
     */
    public function renderPreviewUrl(string $app, string $machineId, ?int $port = null): string
    {
        $template = is_string($this->config['previewUrlTemplate'] ?? null)
            ? $this->config['previewUrlTemplate']
            : 'https://{app}.fly.dev';
        $resolvedPort = $port ?? (is_int($this->config['previewPort'] ?? null) ? $this->config['previewPort'] : self::DEFAULT_PREVIEW_PORT);

        return str_replace(
            ['{app}', '{machineId}', '{port}'],
            [$app, $machineId, (string) $resolvedPort],
            $template,
        );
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

    // -------------------------------------------------------------------------
    // Private helpers
    // -------------------------------------------------------------------------

    private static function sanitizeAppNamePart(string $value): string
    {
        $lower = strtolower($value);
        $replaced = preg_replace('/[^a-z0-9-]+/', '-', $lower) ?? $lower;
        $collapsed = preg_replace('/-+/', '-', $replaced) ?? $replaced;

        return trim($collapsed, '-');
    }

    private static function sanitizeVolumeName(string $value): string
    {
        $lower = strtolower($value);
        $replaced = preg_replace('/[^a-z0-9_]+/', '_', $lower) ?? $lower;
        $trimmed = trim($replaced, '_');

        return substr($trimmed !== '' ? $trimmed : 'workspace', 0, 30);
    }

    private function orgSlug(): string
    {
        if (is_string($this->config['orgSlug'] ?? null) && $this->config['orgSlug'] !== '') {
            return $this->config['orgSlug'];
        }
        $env = getenv('FLY_ORG_SLUG');

        return (is_string($env) && $env !== '') ? $env : 'personal';
    }

    private function region(?string $createRegion = null): string
    {
        if ($createRegion !== null && $createRegion !== '') {
            return $createRegion;
        }
        if (is_string($this->config['region'] ?? null) && $this->config['region'] !== '') {
            return $this->config['region'];
        }

        return self::DEFAULT_REGION;
    }

    private function appPerProject(): bool
    {
        if (array_key_exists('appPerProject', $this->config)) {
            return (bool) $this->config['appPerProject'];
        }

        return getenv('FLY_SANDBOX_APP_PER_PROJECT') !== 'false';
    }

    private function appPrefix(): string
    {
        if (is_string($this->config['appPrefix'] ?? null) && $this->config['appPrefix'] !== '') {
            return $this->config['appPrefix'];
        }
        $env = getenv('FLY_SANDBOX_APP_PREFIX');

        return (is_string($env) && $env !== '') ? $env : self::DEFAULT_APP_PREFIX;
    }

    private function resolveApp(string $projectId): string
    {
        if ($this->appPerProject()) {
            return self::appNameForProject($this->appPrefix(), $projectId);
        }
        if (getenv('NODE_ENV') === 'production') {
            throw new RuntimeException(
                'Shared-app mode is forbidden in production (via FLY_SANDBOX_APP_PER_PROJECT=false or config.appPerProject=false): every Machine in one Fly app shares a 6PN private network, so one tenant\'s sandbox can reach another tenant\'s dev-server ports by private IPv6. Use the default per-project apps, each on its own custom 6PN.',
            );
        }
        $envApp = getenv('FLY_SANDBOX_APP');
        $shared = is_string($this->config['appName'] ?? null) && $this->config['appName'] !== ''
            ? $this->config['appName']
            : (is_string($envApp) && $envApp !== '' ? $envApp : null);
        if ($shared === null) {
            throw new RuntimeException(
                'Shared-app mode needs an app name — set FLY_SANDBOX_APP or config.appName, or leave config.appPerProject at its default (true).',
            );
        }

        return $shared;
    }

    private function networkFor(string $app): ?string
    {
        if (! $this->appPerProject()) {
            return null;
        }

        return is_string($this->config['network'] ?? null) && $this->config['network'] !== ''
            ? $this->config['network']
            : $app;
    }

    /**
     * @return array<string, mixed>|null
     */
    private function previewService(string $action): ?array
    {
        if (($this->config['publicService'] ?? true) === false) {
            return null;
        }

        return [
            'protocol' => 'tcp',
            'internal_port' => is_int($this->config['previewPort'] ?? null) ? $this->config['previewPort'] : self::DEFAULT_PREVIEW_PORT,
            'ports' => [
                ['port' => 80, 'handlers' => ['http'], 'force_https' => true],
                ['port' => 443, 'handlers' => ['tls', 'http']],
            ],
            'autostart' => true,
            'autostop' => $action,
            'min_machines_running' => 0,
        ];
    }

    /**
     * @return list<array{app: string, port: int}>|null
     */
    private function privateServices(?string $createRegion = null): ?array
    {
        if (! $this->appPerProject()) {
            return null;
        }
        $fallback = is_array($this->config['privateServices'] ?? null)
            ? self::normalizePrivateServicesList($this->config['privateServices'])
            : self::parsePrivateServices(is_string($env = getenv('FLY_SANDBOX_PRIVATE_SERVICES')) ? $env : null);
        if ($createRegion === null || $createRegion === self::DEFAULT_REGION) {
            return $fallback;
        }
        $suffix = strtoupper(str_replace('-', '_', $createRegion));
        $variable = "FLY_SANDBOX_PRIVATE_SERVICES_{$suffix}";
        $byRegion = is_array($this->config['privateServicesByRegion'] ?? null) ? $this->config['privateServicesByRegion'] : [];
        $regional = is_array($byRegion[$createRegion] ?? null)
            ? self::normalizePrivateServicesList($byRegion[$createRegion])
            : self::parsePrivateServices(is_string($rEnv = getenv($variable)) ? $rEnv : null);
        if ($regional === null && $fallback !== null && $fallback !== []) {
            throw new RuntimeException(
                sprintf(
                    'No Fly private services are configured for create region "%s"; set %s (or config.privateServicesByRegion.%s). Refusing to reuse another region\'s tenant route.',
                    $createRegion,
                    $variable,
                    $createRegion,
                ),
            );
        }

        return $regional ?? $fallback;
    }

    /**
     * @param  array<mixed>  $items
     * @return list<array{app: string, port: int}>
     */
    private static function normalizePrivateServicesList(array $items): array
    {
        $out = [];
        foreach ($items as $item) {
            if (is_array($item) && is_string($item['app'] ?? null) && is_int($item['port'] ?? null)) {
                $out[] = ['app' => $item['app'], 'port' => $item['port']];
            }
        }

        return $out;
    }

    /**
     * @return list<array{protocol: 'tcp'|'udp', port: int}>|null
     */
    private function configuredEgressPorts(): ?array
    {
        if (array_key_exists('egressAllowedPorts', $this->config) && is_array($this->config['egressAllowedPorts'])) {
            if ($this->config['egressAllowedPorts'] === []) {
                throw new RuntimeException(
                    'config.egressAllowedPorts is empty. Fly derives its deny-all default from an existing allow rule and does not document a rule with no ports, so this provider refuses to send one. Omit the option for no policy, or allow at least one port.',
                );
            }
            $out = [];
            foreach ($this->config['egressAllowedPorts'] as $entry) {
                if (is_array($entry) && (($entry['protocol'] ?? null) === 'tcp' || ($entry['protocol'] ?? null) === 'udp') && is_int($entry['port'] ?? null)) {
                    $out[] = ['protocol' => $entry['protocol'], 'port' => $entry['port']];
                }
            }

            return $out;
        }
        $env = getenv('FLY_SANDBOX_EGRESS_ALLOWED_PORTS');

        return self::parseEgressAllowedPorts(is_string($env) ? $env : null);
    }

    /**
     * @return list<array{protocol: 'tcp'|'udp', port: int}>|null
     */
    private function egressAllowedPorts(?string $createRegion = null): ?array
    {
        return self::mergeEgressPorts($this->configuredEgressPorts(), $this->privateServices($createRegion));
    }

    /**
     * @param  array{privateRoutes?: bool, createRegion?: string, requireCreated?: bool}  $options
     * @return array{routes: array<string, string>, created: bool}
     */
    private function ensureApp(string $app, array $options = []): array
    {
        $existing = $this->client->request("/apps/{$app}", ['nullOn' => [404]]);
        $createdHere = false;
        if ($existing !== null && ($options['requireCreated'] ?? false) === true) {
            return ['routes' => [], 'created' => false];
        }

        if ($existing === null) {
            $body = ['name' => $app, 'org_slug' => $this->orgSlug()];
            $network = $this->networkFor($app);
            if ($network !== null) {
                $body['network'] = $network;
            }
            $created = true;
            try {
                $this->client->request('/apps', ['method' => 'POST', 'body' => $body]);
            } catch (FlyApiError $error) {
                if ($error->status === 409 || $error->status === 422) {
                    $created = false;
                } else {
                    throw $error;
                }
            }
            $createdHere = $created;
        }

        if (($options['requireCreated'] ?? false) === true && ! $createdHere) {
            return ['routes' => [], 'created' => false];
        }

        if ($createdHere && ($this->config['assignSharedIpv4'] ?? false) === true) {
            try {
                $this->client->request("/apps/{$app}/ip_assignments", [
                    'method' => 'POST',
                    'body' => ['type' => is_string($this->config['ipAssignmentType'] ?? null) ? $this->config['ipAssignmentType'] : 'shared_v4'],
                ]);
            } catch (Throwable $error) {
                $this->log('warning', 'Failed to assign shared IPv4 to Fly sandbox app', ['app' => $app, 'error' => $error->getMessage()]);
            }
        }

        $this->applyEgressPolicy($app, $options['createRegion'] ?? null);
        if (($options['privateRoutes'] ?? true) === false) {
            return ['routes' => [], 'created' => $createdHere];
        }

        $routes = $this->ensurePrivateRoutes($app, $existing !== null, $options['createRegion'] ?? null);

        return ['routes' => $routes, 'created' => $createdHere];
    }

    /**
     * @return array<string, string>
     */
    private function ensurePrivateRoutes(string $app, bool $appExisted, ?string $createRegion = null): array
    {
        $services = $this->privateServices($createRegion);
        $network = $this->networkFor($app);
        if ($services === null || $services === [] || $network === null) {
            return [];
        }

        $routes = [];
        if ($appExisted) {
            $key = "{$this->metadataPrefix}.".self::PRIVATE_ROUTES_METADATA_SUFFIX;
            try {
                $machines = $this->client->request("/apps/{$app}/machines", ['nullOn' => [404]]);
                foreach (is_array($machines) ? $machines : [] as $machine) {
                    $recorded = is_array($machine) && is_string($machine['config']['metadata'][$key] ?? null)
                        ? $machine['config']['metadata'][$key]
                        : null;
                    if ($recorded !== null && $recorded !== '') {
                        $routes = self::decodePrivateRoutes($recorded);
                        break;
                    }
                }
            } catch (Throwable) {
                // Reallocate.
            }
        }

        foreach ($services as $service) {
            if (isset($routes[$service['app']])) {
                continue;
            }
            $ipType = is_string($this->config['privateIpAssignmentType'] ?? null)
                ? $this->config['privateIpAssignmentType']
                : self::DEFAULT_PRIVATE_IP_TYPE;
            $assignment = $this->client->request('/apps/'.$service['app'].'/ip_assignments', [
                'method' => 'POST',
                'body' => ['type' => $ipType, 'network' => $network],
            ]);
            if (! is_array($assignment) || ! is_string($assignment['ip'] ?? null) || $assignment['ip'] === '') {
                throw new RuntimeException(
                    sprintf('Fly allocated a private address on app "%s" for network "%s" but returned no address, so it can never be released.', $service['app'], $network),
                );
            }
            $routes[$service['app']] = $assignment['ip'];
        }

        return $routes;
    }

    /**
     * @param  array<string, string>  $routes
     */
    private function releasePrivateRoutes(array $routes, ?string $network): void
    {
        if ($routes === [] || $network === null) {
            return;
        }
        foreach ($routes as $target => $ip) {
            try {
                $listed = $this->client->request("/apps/{$target}/ip_assignments");
                $assignments = is_array($listed) && array_is_list($listed)
                    ? $listed
                    : (is_array($listed) && is_array($listed['ips'] ?? $listed['ip_assignments'] ?? null)
                        ? ($listed['ips'] ?? $listed['ip_assignments'])
                        : []);
                $matched = false;
                foreach ($assignments as $candidate) {
                    if (! is_array($candidate) || ($candidate['ip'] ?? null) !== $ip) {
                        continue;
                    }
                    $candNet = $candidate['network'] ?? null;
                    $resolvedNet = is_string($candNet)
                        ? $candNet
                        : (is_array($candNet) && ($candNet['org_slug'] ?? null) === $this->orgSlug()
                            ? (is_string($candNet['name'] ?? null) ? $candNet['name'] : '')
                            : null);
                    if ($resolvedNet === $network) {
                        $matched = true;
                        break;
                    }
                }
                if (! $matched) {
                    continue;
                }
                $this->client->request('/apps/'.$target.'/ip_assignments/'.rawurlencode($ip), [
                    'method' => 'DELETE',
                    'nullOn' => [404],
                ]);
            } catch (Throwable $error) {
                $this->log('warning', 'Failed to release Fly private (Flycast) address', ['target' => $target, 'ip' => $ip, 'error' => $error->getMessage()]);
            }
        }
    }

    private function applyEgressPolicy(string $app, ?string $createRegion = null): void
    {
        $ports = $this->egressAllowedPorts($createRegion);
        if ($ports === null) {
            return;
        }
        $name = is_string($this->config['egressPolicyName'] ?? null)
            ? $this->config['egressPolicyName']
            : self::DEFAULT_EGRESS_POLICY_NAME;
        $id = null;
        try {
            $listed = $this->client->request("/apps/{$app}/network_policies", ['nullOn' => [404]]);
            $id = self::extractPolicyId($listed, $name);
        } catch (Throwable) {
            // Fall through to create.
        }
        $policy = [
            'name' => $name,
            'selector' => ['all' => true],
            'rules' => [['action' => 'allow', 'direction' => 'egress', 'ports' => $ports]],
        ];
        if ($id !== null) {
            $policy['id'] = $id;
        }
        $this->client->request("/apps/{$app}/network_policies", [
            'method' => 'POST',
            'body' => $policy,
        ]);
    }

    /**
     * @return list<array{protocol: 'tcp'|'udp', port: int}>|null
     */
    private function readAppliedPolicyPorts(string $app): ?array
    {
        $name = is_string($this->config['egressPolicyName'] ?? null)
            ? $this->config['egressPolicyName']
            : self::DEFAULT_EGRESS_POLICY_NAME;
        try {
            $listed = $this->client->request("/apps/{$app}/network_policies", ['nullOn' => [404]]);

            return self::extractPolicyPorts($listed, $name);
        } catch (Throwable) {
            return null;
        }
    }

    private function createProbeMachine(string $app): string
    {
        $envImage = getenv('FLY_SANDBOX_IMAGE');
        $image = (is_string($this->config['egressProbeImage'] ?? null) ? $this->config['egressProbeImage'] : null)
            ?? (is_string($this->config['baseImage'] ?? null) ? $this->config['baseImage'] : null)
            ?? (is_string($envImage) && $envImage !== '' ? $envImage : self::DEFAULT_IMAGE);

        $machine = $this->client->request("/apps/{$app}/machines", [
            'method' => 'POST',
            'body' => [
                'region' => $this->region(),
                'config' => [
                    'image' => $image,
                    'env' => [
                        'HTTP_PROXY' => '',
                        'HTTPS_PROXY' => '',
                        'http_proxy' => '',
                        'https_proxy' => '',
                        'NO_PROXY' => '',
                        'no_proxy' => '',
                    ],
                    'metadata' => ["{$this->metadataPrefix}.egressProbe" => 'true'],
                    'guest' => ['cpus' => 1, 'cpu_kind' => 'shared', 'memory_mb' => 256],
                    'init' => ['exec' => ['sleep', '300']],
                    'restart' => ['policy' => 'no'],
                    'auto_destroy' => true,
                ],
            ],
            'attempts' => 6,
            'retryStatuses' => [404],
        ]);
        if (! is_array($machine) || ! is_string($machine['id'] ?? null) || $machine['id'] === '') {
            throw new RuntimeException('Fly probe Machine creation returned no Machine id.');
        }

        return $machine['id'];
    }

    private function waitForStarted(string $app, string $machineId): void
    {
        $totalSeconds = max(1, is_int($this->config['startTimeoutSeconds'] ?? null) ? $this->config['startTimeoutSeconds'] : self::DEFAULT_START_TIMEOUT_SECONDS);
        $deadline = microtime(true) + $totalSeconds;
        $lastState = null;
        $lastError = null;

        for (; ;) {
            $remaining = (int) ceil($deadline - microtime(true));
            $seconds = max(1, min($remaining, self::MAX_WAIT_SECONDS));
            try {
                $this->client->request(
                    "/apps/{$app}/machines/{$machineId}/wait?state=started&timeout={$seconds}",
                    ['attempts' => 1, 'timeoutMs' => ($seconds + 15) * 1000],
                );

                return;
            } catch (Throwable $error) {
                $lastError = $error;
                $machine = null;
                try {
                    $res = $this->client->request("/apps/{$app}/machines/{$machineId}", ['nullOn' => [404]]);
                    if (is_array($res)) {
                        $machine = $res;
                    }
                } catch (Throwable) {
                    // Leave null.
                }
                if (($machine['state'] ?? null) === 'started') {
                    return;
                }
                $lastState = is_string($machine['state'] ?? null) ? $machine['state'] : null;
                if ($lastState !== 'created' && $lastState !== 'starting') {
                    break;
                }
                if (microtime(true) >= $deadline) {
                    break;
                }
                ($this->client->sleep)(1000);
            }
        }

        throw new RuntimeException(
            sprintf(
                'Fly Machine %s in app "%s" did not reach "started" within %ds (last observed state: %s).',
                $machineId,
                $app,
                $totalSeconds,
                $lastState ?? 'unknown',
            ),
            0,
            $lastError,
        );
    }

    private function readMachineState(string $app, string $machineId): ?string
    {
        try {
            $machine = $this->client->request("/apps/{$app}/machines/{$machineId}", ['nullOn' => [404]]);

            return is_array($machine) && is_string($machine['state'] ?? null) ? $machine['state'] : null;
        } catch (Throwable) {
            return null;
        }
    }

    private function withMachineState(Throwable $error, string $machineId, ?string $state): Throwable
    {
        if (! ($error instanceof FlyApiError) || $error->status !== 412 || stripos($error->getMessage(), 'machine state:') !== false) {
            return $error;
        }

        return new FlyApiError(
            $error->method,
            $error->path,
            $error->status,
            sprintf('%s (machine %s state: %s)', $error->body, $machineId, $state ?? 'unreadable'),
            $error,
        );
    }

    /**
     * @return list<string>
     */
    private function appsToEnumerate(): array
    {
        if (! $this->appPerProject()) {
            return [$this->resolveApp('unused')];
        }
        $org = $this->orgSlug();
        try {
            $listing = $this->client->request('/apps?org_slug='.rawurlencode($org), ['requireJson' => true]);
        } catch (Throwable $error) {
            throw new RuntimeException(
                sprintf('Cannot enumerate Fly sandboxes: listing the apps of org "%s" failed. Refusing to report a partial result.', $org),
                0,
                $error,
            );
        }
        if (! is_array($listing) || ! is_array($listing['apps'] ?? null)) {
            throw new RuntimeException(sprintf('Cannot enumerate Fly sandboxes: invalid app listing response for org "%s"', $org));
        }
        $appNames = [];
        foreach ($listing['apps'] as $app) {
            if (! is_array($app) || ! is_string($app['name'] ?? null) || trim($app['name']) === '') {
                throw new RuntimeException(sprintf('Cannot enumerate Fly sandboxes: invalid app listing response for org "%s"', $org));
            }
            $appNames[] = $app['name'];
        }
        if (
            (is_string($listing['next_cursor'] ?? null) && $listing['next_cursor'] !== '')
            || count(array_unique($appNames)) !== count($appNames)
            || (array_key_exists('total_apps', $listing) && (! is_int($listing['total_apps']) || $listing['total_apps'] < 0))
        ) {
            throw new RuntimeException(sprintf('Cannot enumerate Fly sandboxes: incomplete or invalid app listing for org "%s"', $org));
        }
        if (is_int($listing['total_apps'] ?? null) && count($appNames) < $listing['total_apps']) {
            throw new RuntimeException(
                sprintf('Fly returned %d of %d apps for org "%s" — this listing is TRUNCATED, so some sandboxes would be missing from the result.', count($appNames), $listing['total_apps'], $org),
            );
        }

        $namespace = self::appNameNamespace($this->appPrefix());
        $owned = [];
        foreach ($appNames as $name) {
            foreach ($namespace['searchPrefixes'] as $sp) {
                if (str_starts_with($name, $sp)) {
                    $owned[] = $name;
                    break;
                }
            }
        }

        return $owned;
    }

    /**
     * @param  array<string, mixed>  $machine
     */
    private static function firstStartedAt(array $machine): ?string
    {
        $events = is_array($machine['events'] ?? null) ? $machine['events'] : [];
        $earliest = null;
        foreach ($events as $event) {
            if (is_array($event) && ($event['type'] ?? null) === 'start' && is_int($event['timestamp'] ?? null)) {
                if ($earliest === null || $event['timestamp'] < $earliest) {
                    $earliest = $event['timestamp'];
                }
            }
        }
        if ($earliest === null) {
            return null;
        }
        $seconds = intdiv($earliest, 1000);
        $millis = $earliest % 1000;

        return gmdate('Y-m-d\TH:i:s', $seconds).sprintf('.%03dZ', $millis);
    }

    /**
     * @param  list<array{protocol: 'tcp'|'udp', port: int}>  $ports
     */
    private static function formatPorts(array $ports): string
    {
        return implode(', ', array_map(static fn (array $p): string => "{$p['protocol']}/{$p['port']}", $ports));
    }

    /**
     * @return array<string, mixed>|null
     */
    private static function findPolicy(mixed $response, string $name): ?array
    {
        $list = null;
        if (is_array($response) && array_is_list($response)) {
            $list = $response;
        } elseif (is_array($response)) {
            foreach (['policies', 'network_policies', 'data'] as $key) {
                if (is_array($response[$key] ?? null)) {
                    $list = $response[$key];
                    break;
                }
            }
        }
        if ($list === null) {
            return null;
        }
        foreach ($list as $entry) {
            if (is_array($entry) && ($entry['name'] ?? null) === $name) {
                return $entry;
            }
        }

        return null;
    }

    /**
     * @param  Closure(list<string>, int): array{stdout?: string, stderr?: string, exit_code?: int, exit_signal?: int}  $rawExec
     */
    private static function writeScriptChunked(Closure $rawExec, string $path, string $script): void
    {
        $b64 = base64_encode($script);
        $len = strlen($b64);
        for ($i = 0; $i < $len || $i === 0; $i += self::SCRIPT_SPILL_CHUNK_BASE64) {
            $first = $i === 0;
            $chunk = substr($b64, $i, self::SCRIPT_SPILL_CHUNK_BASE64);
            $redir = $first ? '>' : '>>';
            $write = 'printf %s '.self::shellQuote($chunk)." | base64 -d {$redir} {$path}";
            $cmd = $first ? 'mkdir -p '.self::WORK_DIR." && {$write}" : $write;
            $written = self::toExecResult($rawExec(['sh', '-c', $cmd], self::CONTROL_EXEC_TIMEOUT_SECONDS));
            if ($written['exitCode'] !== 0) {
                $err = $written['stderr'] !== '' ? $written['stderr'] : $written['stdout'];
                throw new RuntimeException(
                    $first
                        ? "Failed to create the Fly exec work dir or stage the script: {$err}"
                        : "Failed to stage a Fly exec script chunk: {$err}",
                );
            }
        }
    }

    /**
     * @param  Closure(list<string>, int): array{stdout?: string, stderr?: string, exit_code?: int, exit_signal?: int}  $rawExec
     * @return array{stdout: string, stderr: string, exitCode: int}
     */
    private static function execDetached(Closure $rawExec, string $script, int $budgetMs, ?Closure $sleep = null): array
    {
        $runId = bin2hex(random_bytes(8));
        $scriptPath = self::WORK_DIR."/{$runId}.sh";
        $outPath = self::WORK_DIR."/{$runId}.out";
        $errPath = self::WORK_DIR."/{$runId}.err";
        $rcPath = self::WORK_DIR."/{$runId}.rc";

        self::writeScriptChunked($rawExec, $scriptPath, $script);

        $waitSteps = self::LAUNCH_WAIT_SECONDS * 5;
        $launcher = implode("\n", [
            "nohup sh -c 'sh {$scriptPath} > {$outPath} 2> {$errPath}; printf %s \"\$?\" > {$rcPath}' > /dev/null 2>&1 < /dev/null &",
            "printf %s {$runId}",
            "i=0; while [ ! -s {$rcPath} ] && [ \"\$i\" -lt {$waitSteps} ]; do sleep 0.2; i=\$((i+1)); done",
            "if [ -s {$rcPath} ]; then printf '\\n".self::LAUNCH_DONE_MARKER." %s %s %s\\n' \"\$(cat {$rcPath})\" \"\$(stat -c %s {$outPath} 2>/dev/null || echo 0)\" \"\$(stat -c %s {$errPath} 2>/dev/null || echo 0)\"; fi",
        ]);

        $deadline = microtime(true) + ($budgetMs / 1000.0);
        $launch = self::toExecResult($rawExec(['sh', '-c', $launcher], self::CONTROL_EXEC_TIMEOUT_SECONDS));
        if ($launch['exitCode'] !== 0) {
            $err = $launch['stderr'] !== '' ? $launch['stderr'] : $launch['stdout'];
            throw new RuntimeException("Failed to launch detached command on Fly Machine: {$err}");
        }

        $rc = null;
        $sizes = null;
        if (preg_match('/^'.self::LAUNCH_DONE_MARKER.' (\S+) (\d+) (\d+)$/m', $launch['stdout'], $m) === 1) {
            $rc = $m[1];
            $sizes = ['stdout' => (int) $m[2], 'stderr' => (int) $m[3]];
        }

        while ($rc === null && microtime(true) < $deadline) {
            if ($sleep !== null) {
                $sleep(2000);
            } else {
                usleep(2_000_000);
            }
            $poll = self::toExecResult($rawExec(['sh', '-c', "cat {$rcPath} 2>/dev/null"], self::CONTROL_EXEC_TIMEOUT_SECONDS));
            $val = trim($poll['stdout']);
            if ($val !== '') {
                $rc = $val;
                break;
            }
        }

        if ($sizes === null) {
            $sizeRes = self::toExecResult($rawExec(
                ['sh', '-c', "stat -c %s {$outPath} 2>/dev/null || echo 0; stat -c %s {$errPath} 2>/dev/null || echo 0"],
                self::CONTROL_EXEC_TIMEOUT_SECONDS,
            ));
            if ($sizeRes['exitCode'] !== 0) {
                throw new RuntimeException('Failed to inspect the detached command\'s output files: '.($sizeRes['stderr'] ?: $sizeRes['stdout']));
            }
            $parts = explode("\n", trim($sizeRes['stdout']));
            $sizes = [
                'stdout' => ctype_digit(trim($parts[0])) ? (int) trim($parts[0]) : 0,
                'stderr' => isset($parts[1]) && ctype_digit(trim($parts[1])) ? (int) trim($parts[1]) : 0,
            ];
        }

        $stdout = self::collectSpool($rawExec, $outPath, min($sizes['stdout'], self::MAX_CAPTURED_OUTPUT_BYTES));
        $stderr = self::collectSpool($rawExec, $errPath, min($sizes['stderr'], self::MAX_CAPTURED_OUTPUT_BYTES));

        if ($rc === null) {
            return ['stdout' => $stdout, 'stderr' => $stderr, 'exitCode' => self::INDETERMINATE_EXIT_CODE];
        }

        try {
            $rawExec(['sh', '-c', 'rm -f '.self::WORK_DIR."/{$runId}.*"], self::CONTROL_EXEC_TIMEOUT_SECONDS);
        } catch (Throwable) {
            // Best-effort cleanup.
        }

        return [
            'stdout' => $stdout,
            'stderr' => $stderr,
            'exitCode' => preg_match('/^-?\d+$/', $rc) === 1 ? (int) $rc : self::INDETERMINATE_EXIT_CODE,
        ];
    }

    /**
     * @param  Closure(list<string>, int): array{stdout?: string, stderr?: string, exit_code?: int, exit_signal?: int}  $rawExec
     */
    private static function collectSpool(Closure $rawExec, string $path, int $size): string
    {
        $parts = '';
        $chunkBytes = self::COLLECT_CHUNK_BYTES;
        for ($offset = 0; $offset < $size;) {
            $received = null;
            $want = 0;
            $receivedBytes = 0;
            for ($attempt = 1; $attempt <= self::COLLECT_ATTEMPTS; $attempt++) {
                $want = min($chunkBytes, $size - $offset);
                $read = self::toExecResult($rawExec(
                    ['sh', '-c', 'tail -c +'.($offset + 1)." {$path} 2>/dev/null | head -c {$want} | base64 -w0"],
                    self::CONTROL_EXEC_TIMEOUT_SECONDS,
                ));
                if ($read['exitCode'] !== 0) {
                    throw new RuntimeException('Failed to read the detached command\'s output back: '.($read['stderr'] ?: $read['stdout']));
                }
                $decoded = base64_decode(trim($read['stdout']), true);
                if ($decoded === false) {
                    $decoded = '';
                }
                $receivedBytes = strlen($decoded);
                if ($receivedBytes === $want) {
                    $received = $decoded;
                    break;
                }
                $chunkBytes = max(self::MIN_COLLECT_CHUNK_BYTES, intdiv($want, 2));
            }
            if ($received === null) {
                throw new RuntimeException(
                    sprintf('The detached command\'s output could not be collected: the Fly exec transport returned %d of %d bytes at offset %d of %s.', $receivedBytes, $want, $offset, $path),
                );
            }
            $parts .= $received;
            $offset += $want;
        }

        return $parts;
    }

    private function requireStore(): object
    {
        if ($this->store === null) {
            throw new RuntimeException(
                'No template store is configured for the Fly.io sandbox provider. Fly cannot commit a running Machine to an image, so templates are tar archives in S3-compatible object storage: set templateBucket/templateAccessKeyId/templateSecretAccessKey (or BUCKET_NAME/AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, which `fly storage create` sets) plus templateEndpoint (AWS_ENDPOINT_URL_S3) for a non-AWS endpoint such as Tigris.',
            );
        }

        return $this->store;
    }

    private function storePrefix(object $store): string
    {
        return property_exists($store, 'prefix') && is_string($store->prefix) ? rtrim($store->prefix, '/') : self::DEFAULT_TEMPLATE_PREFIX;
    }

    private function storeBucket(object $store): string
    {
        return property_exists($store, 'bucket') && is_string($store->bucket) ? $store->bucket : '';
    }

    private function presignExpirySeconds(): int
    {
        $configured = is_int($this->config['templateUrlExpirySeconds'] ?? null)
            ? $this->config['templateUrlExpirySeconds']
            : self::DEFAULT_PRESIGN_EXPIRY_SECONDS;

        return max(60, min($configured, self::MAX_PRESIGN_EXPIRY_SECONDS));
    }

    private function transferTimeoutMs(): int
    {
        $configured = is_int($this->config['templateTransferTimeoutMs'] ?? null)
            ? $this->config['templateTransferTimeoutMs']
            : self::DEFAULT_TRANSFER_TIMEOUT_MS;

        return max(1000, $configured);
    }

    private function maxArchiveBytes(): int
    {
        $configured = is_int($this->config['templateMaxArchiveBytes'] ?? null)
            ? $this->config['templateMaxArchiveBytes']
            : self::MAX_ARCHIVE_BYTES;

        return max(1, min($configured, self::MAX_ARCHIVE_BYTES));
    }

    /**
     * @return array{
     *   template: array{id: string, ref: string, createdAt: string, sizeBytes: ?int, label?: string, inUse: bool},
     *   manifest: array{schema: int, id: string, capturePaths: list<string>, createdAt: string, sizeBytes: int, label?: string}
     * }|null
     */
    private function readTemplate(string $templateId): ?array
    {
        self::assertTemplateId($templateId);
        $store = $this->requireStore();
        if (! method_exists($store, 'list') || ! method_exists($store, 'getText')) {
            throw new RuntimeException('Template store is missing required methods (list/getText)');
        }
        $prefix = $this->storePrefix($store);
        $objects = $store->list("{$prefix}/{$templateId}/");
        $grouped = self::groupStoreObjects($prefix, is_array($objects) ? $objects : []);
        $entry = $grouped[$templateId] ?? null;
        if ($entry === null || $entry['manifest'] === null) {
            return null;
        }
        $body = $store->getText(self::manifestKey($prefix, $templateId));
        if (! is_string($body)) {
            return null;
        }
        $manifest = $this->parseManifest($body, $templateId);
        if ($manifest === null || $entry['archive'] === null) {
            return null;
        }
        $ttlMs = $this->transferTimeoutMs() + self::LEASE_GRACE_MS;
        $inUse = self::hasLiveLease($entry['leases'], $ttlMs, (int) floor(microtime(true) * 1000));

        return [
            'template' => $this->toTemplate($this->storeBucket($store), $prefix, $manifest, $entry['archive'], $inUse),
            'manifest' => $manifest,
        ];
    }

    /**
     * @param  array{schema: int, id: string, capturePaths: list<string>, createdAt: string, sizeBytes: int, label?: string}  $manifest
     */
    private function restoreTemplate(string $app, string $machineId, string $templateId, array $manifest): void
    {
        $store = $this->requireStore();
        if (! method_exists($store, 'putText') || ! method_exists($store, 'presignGet')) {
            throw new RuntimeException('Template store is missing required methods (putText/presignGet)');
        }
        $prefix = $this->storePrefix($store);
        $leaseId = preg_replace('/[^A-Za-z0-9_.-]/', '_', $machineId.'-'.base_convert((string) ((int) (microtime(true) * 1000)), 10, 36)) ?? $machineId;
        $leaseKey = self::leaseKey($prefix, $templateId, $leaseId);

        $this->waitForStarted($app, $machineId);
        $store->putText($leaseKey, gmdate('Y-m-d\TH:i:s.000\Z'), 'text/plain');
        try {
            $url = (string) $store->presignGet(self::archiveKey($prefix, $templateId), $this->presignExpirySeconds());
            $result = self::execCommand(
                $this->rawExec($app, $machineId),
                self::buildRestoreCommand($manifest['capturePaths'], $url),
                ['cwd' => '/', 'timeout' => $this->transferTimeoutMs()],
                '/',
                $this->client->sleep,
            );
            if ($result['exitCode'] !== 0) {
                $output = substr($result['stderr'], 0, 500) ?: substr($result['stdout'], 0, 500);
                throw new RuntimeException(
                    sprintf('Restoring template "%s" into Fly Machine %s failed (exit %d): %s', $templateId, $machineId, $result['exitCode'], $output),
                );
            }
        } finally {
            $this->discardStoreKeys($store, [$leaseKey]);
        }
    }

    /**
     * @param  array<mixed>  $objects
     * @return array<string, array{
     *   manifest: ?array{key: string, size: int, lastModified: ?string},
     *   archive: ?array{key: string, size: int, lastModified: ?string},
     *   leases: list<array{key: string, size: int, lastModified: ?string}>
     * }>
     */
    private static function groupStoreObjects(string $prefix, array $objects): array
    {
        $grouped = [];
        $lead = rtrim($prefix, '/').'/';
        foreach ($objects as $obj) {
            if (! is_array($obj) || ! is_string($obj['key'] ?? null)) {
                continue;
            }
            $key = $obj['key'];
            if (! str_starts_with($key, $lead)) {
                continue;
            }
            $rest = substr($key, strlen($lead));
            $slash = strpos($rest, '/');
            if ($slash === false || $slash <= 0) {
                continue;
            }
            $id = substr($rest, 0, $slash);
            $tail = substr($rest, $slash + 1);
            $item = [
                'key' => $key,
                'size' => is_int($obj['size'] ?? null) ? $obj['size'] : 0,
                'lastModified' => is_string($obj['lastModified'] ?? null) ? $obj['lastModified'] : null,
            ];
            if (! isset($grouped[$id])) {
                $grouped[$id] = ['manifest' => null, 'archive' => null, 'leases' => []];
            }
            if ($tail === 'manifest.json') {
                $grouped[$id]['manifest'] = $item;
            } elseif ($tail === 'archive.tar.gz') {
                $grouped[$id]['archive'] = $item;
            } elseif (str_starts_with($tail, 'leases/')) {
                $grouped[$id]['leases'][] = $item;
            }
        }

        return $grouped;
    }

    /**
     * @return array{schema: int, id: string, capturePaths: list<string>, createdAt: string, sizeBytes: int, label?: string}|null
     */
    private function parseManifest(string $body, string $templateId): ?array
    {
        $parsed = json_decode($body, true);
        if (! is_array($parsed) || ($parsed['schema'] ?? null) !== 1 || ! is_array($parsed['capturePaths'] ?? null) || $parsed['capturePaths'] === []) {
            return null;
        }
        $paths = [];
        foreach ($parsed['capturePaths'] as $p) {
            if (is_string($p)) {
                $paths[] = $p;
            }
        }
        if ($paths === []) {
            return null;
        }
        $out = [
            'schema' => 1,
            'id' => is_string($parsed['id'] ?? null) ? $parsed['id'] : $templateId,
            'capturePaths' => $paths,
            'createdAt' => is_string($parsed['createdAt'] ?? null) ? $parsed['createdAt'] : '',
            'sizeBytes' => is_int($parsed['sizeBytes'] ?? null) ? $parsed['sizeBytes'] : 0,
        ];
        if (is_string($parsed['label'] ?? null) && $parsed['label'] !== '') {
            $out['label'] = $parsed['label'];
        }

        return $out;
    }

    /**
     * @param  array{schema: int, id: string, capturePaths: list<string>, createdAt: string, sizeBytes: int, label?: string}  $manifest
     * @param  array{key: string, size: int, lastModified: ?string}  $archive
     * @return array{id: string, ref: string, createdAt: string, sizeBytes: ?int, label?: string, inUse: bool}
     */
    private function toTemplate(string $bucket, string $prefix, array $manifest, array $archive, bool $inUse): array
    {
        $out = [
            'id' => $manifest['id'],
            'ref' => self::templateRef($bucket, $prefix, $manifest['id']),
            'createdAt' => $manifest['createdAt'] !== '' ? $manifest['createdAt'] : ($archive['lastModified'] ?? ''),
            'sizeBytes' => $archive['size'],
            'inUse' => $inUse,
        ];
        if (isset($manifest['label'])) {
            $out['label'] = $manifest['label'];
        }

        return $out;
    }

    /**
     * @param  list<string>  $keys
     */
    private function discardStoreKeys(object $store, array $keys): void
    {
        try {
            if (method_exists($store, 'remove')) {
                $store->remove($keys);
            }
        } catch (Throwable) {
            // Best-effort cleanup.
        }
    }
}
