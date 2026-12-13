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
use Throwable;

final class FlyioSpritesCodeSandbox
{
    public const string DEFAULT_BASE_URL = 'https://api.sprites.dev';

    public const string DEFAULT_NAME_PREFIX = 'mol-';

    public const string SPRITES_URL_SUFFIX = '.sprites.app';

    public const string SPRITES_ACCESS_SHIM_PATH = '/etc/mol/sprites-access-shim.cjs';

    public const string SPRITES_ACCESS_SHIM_SOURCE = <<<'JS'
// Sprites access(2) EACCES workaround — REMOVE when Fly fixes cold-restore.
//
// Platform bug (docs/sprites-cold-restore-bug-report.md, molecule-workspace):
// after a sprite rehydrates from cold storage, access(2) returns EACCES for
// paths written before the sleep while stat/read/readdir all succeed. Node's
// fs.existsSync/fs.accessSync sit on access(2), so Vite's boot check (and any
// existsSync-gated tool) dies on every rehydrated sandbox. This preload falls
// back to stat(2) for existence checks. Permission checks use the original
// access(2) decision.
'use strict'
const fs = require('fs')

const origAccessSync = fs.accessSync
const origAccess = fs.access
const origPromisesAccess = fs.promises.access
const origExistsSync = fs.existsSync

const isBuggedEacces = (err) => !!err && err.code === 'EACCES'
const isExistenceCheck = (mode) => mode == null || mode === fs.constants.F_OK

fs.accessSync = function accessSync(path, mode) {
  try {
    return origAccessSync.call(fs, path, mode)
  } catch (err) {
    if (!isBuggedEacces(err) || !isExistenceCheck(mode)) throw err
    fs.statSync(path) // throws (e.g. ENOENT) when the path is genuinely absent
    return undefined
  }
}

fs.access = function access(path, mode, callback) {
  if (typeof mode === 'function') {
    callback = mode
    mode = undefined
  }
  origAccess.call(fs, path, mode, (err) => {
    if (!isBuggedEacces(err) || !isExistenceCheck(mode)) return callback(err)
    fs.stat(path, (statErr) => callback(statErr ? err : null))
  })
}

fs.promises.access = async function access(path, mode) {
  try {
    return await origPromisesAccess.call(fs.promises, path, mode)
  } catch (err) {
    if (!isBuggedEacces(err) || !isExistenceCheck(mode)) throw err
    await fs.promises.stat(path) // rethrows when genuinely absent
    return undefined
  }
}

fs.existsSync = function existsSync(path) {
  // existsSync swallows the bugged EACCES into a plain false — double-check
  // with stat before agreeing that the path is missing.
  if (origExistsSync.call(fs, path)) return true
  try {
    fs.statSync(path)
    return true
  } catch {
    return false
  }
}

JS;

    private const int MAX_NAME_LENGTH = 63;

    private const int EGRESS_PROBE_TIMEOUT_SECONDS = 8;

    private const int EGRESS_POLICY_PROPAGATION_MS = 30_000;

    private const int EGRESS_POLICY_POLL_MS = 3_000;

    private const string ENV_NAME_PATTERN = '/^[A-Za-z_][A-Za-z0-9_]*$/';

    public readonly string $name;

    /** @var array<string, mixed> */
    private array $config;

    private object $client;

    private string $prefix;

    private ?Bonds $bonds;

    /** @var (Closure(int): void)|null */
    private ?Closure $sleepHook;

    public bool $warnedNoFileWatch = false;

    /**
     * @param  array{
     *   token?: string,
     *   baseUrl?: string,
     *   namePrefix?: string,
     *   urlAuth?: 'public'|'sprite',
     *   requestTimeoutMs?: int,
     *   defaultNetworkRules?: list<array<string, mixed>>,
     *   extraViteAllowedHosts?: list<string>,
     *   egressPropagationMs?: int,
     *   sleep?: Closure(int): void
     * }  $config
     */
    public function __construct(
        array $config = [],
        ?object $client = null,
        ?ClientInterface $http = null,
        ?Bonds $bonds = null,
    ) {
        $this->name = 'sprites';
        $this->config = $config;
        $this->prefix = $config['namePrefix'] ?? self::DEFAULT_NAME_PREFIX;
        $this->bonds = $bonds;
        $this->sleepHook = $config['sleep'] ?? null;

        if ($client !== null) {
            $this->client = $client;
        } else {
            $envToken = getenv('SPRITE_TOKEN');
            $token = $config['token'] ?? (is_string($envToken) ? $envToken : '');
            if ($token === '') {
                throw new RuntimeException('Sprites provider needs a token: set SPRITE_TOKEN or pass config.token.');
            }
            $envBase = getenv('SPRITES_API_URL');
            $baseUrl = rtrim($config['baseUrl'] ?? (is_string($envBase) && $envBase !== '' ? $envBase : self::DEFAULT_BASE_URL), '/');
            $timeoutMs = $config['requestTimeoutMs'] ?? 30_000;
            $httpClient = $http ?? new Client(['base_uri' => $baseUrl, 'http_errors' => false]);
            $this->client = new SpritesHttpClient($httpClient, $token, $timeoutMs);
        }
    }

    public static function spriteNameFor(string $prefix, string $projectId): string
    {
        $lower = strtolower($projectId);
        $replaced = preg_replace('/[^a-z0-9-]+/', '-', $lower) ?? $lower;
        $sanitized = trim($replaced, '-');
        if ($sanitized === '') {
            throw new RuntimeException(sprintf('Cannot derive a sprite name from project id %s.', json_encode($projectId, JSON_THROW_ON_ERROR)));
        }

        return substr($prefix.$sanitized, 0, self::MAX_NAME_LENGTH);
    }

    public static function mapSpriteStatus(?string $status): string
    {
        return match (strtolower($status ?? '')) {
            'running' => 'running',
            'warm' => 'sleeping',
            'cold' => 'stopped',
            default => 'creating',
        };
    }

    /**
     * @param  array<string, string>  $env
     */
    public static function renderPlatformEnv(array $env): string
    {
        self::assertEnvNames($env);
        $lines = [];
        foreach ($env as $k => $v) {
            $cleaned = str_replace(["\r", "\n"], '', $v);
            $escaped = str_replace("'", "'\"'\"'", $cleaned);
            $lines[] = "export {$k}='{$escaped}'";
        }

        return implode("\n", $lines)."\n";
    }

    /**
     * @param  array{
     *   name: string,
     *   cmd: string,
     *   args: list<string>,
     *   dir?: string,
     *   env?: array<string, string>,
     *   httpPort?: int
     * }  $spec
     */
    public static function ensureService(object $sprite, array $spec): void
    {
        $existing = self::getServiceOrNull($sprite, $spec['name']);
        $matches = self::matchesServiceDefinition($existing, $spec);

        if ($existing !== null && ! $matches) {
            try {
                if (method_exists($sprite, 'stopService')) {
                    $sprite->stopService($spec['name']);
                }
            } catch (Throwable) {
                // Stopping a service that is not running fails; continue.
            }
            try {
                if (method_exists($sprite, 'deleteService')) {
                    $sprite->deleteService($spec['name']);
                }
            } catch (Throwable) {
                // Best-effort clearance.
            }
        }

        if ($existing === null || ! $matches) {
            if (! method_exists($sprite, 'createService')) {
                throw new RuntimeException('Sprite does not expose createService()');
            }
            $payload = [
                'cmd' => $spec['cmd'],
                'args' => $spec['args'],
            ];
            if (isset($spec['dir']) && $spec['dir'] !== '') {
                $payload['dir'] = $spec['dir'];
            }
            if (isset($spec['env'])) {
                $payload['env'] = $spec['env'];
            }
            if (array_key_exists('httpPort', $spec)) {
                $payload['httpPort'] = $spec['httpPort'];
            }
            $stream = $sprite->createService($spec['name'], $payload);
            if (is_iterable($stream)) {
                try {
                    foreach ($stream as $_event) {
                        // Drain startup log stream.
                    }
                } catch (Throwable) {
                    // Read-back below decides success.
                }
            }
        }

        $final = self::getServiceOrNull($sprite, $spec['name']);
        if (! self::matchesServiceDefinition($final, $spec)) {
            throw new RuntimeException(
                sprintf(
                    'Service "%s" did not take the requested definition — a running service silently keeps its old command (stop it first).',
                    $spec['name'],
                ),
            );
        }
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
     *   resources?: array{cpu?: int, memoryMB?: int, diskMB?: int}
     * }  $config
     */
    public function create(array $config): FlyioSpriteSandbox
    {
        if (isset($config['templateId']) && $config['templateId'] !== '') {
            throw new RuntimeException(
                sprintf(
                    'Sprites cannot boot from template "%s": checkpoints are per-sprite and cannot seed a new one. Warm the pool instead.',
                    $config['templateId'],
                ),
            );
        }

        $env = $config['env'] ?? [];
        self::assertEnvNames($env);
        $name = self::spriteNameFor($this->prefix, $config['projectId']);

        $createOpts = [
            'environment' => $env,
            'urlSettings' => ['auth' => $this->config['urlAuth'] ?? 'public'],
            'waitForCapacity' => true,
        ];
        if (isset($config['resources'])) {
            $res = $config['resources'];
            $spriteCfg = [];
            if (isset($res['cpu'])) {
                $spriteCfg['cpus'] = $res['cpu'];
            }
            if (isset($res['memoryMB'])) {
                $spriteCfg['ramMB'] = $res['memoryMB'];
            }
            if (isset($res['diskMB']) && $res['diskMB'] > 0) {
                $spriteCfg['storageGB'] = max(1, (int) ceil($res['diskMB'] / 1024));
            }
            $createOpts['config'] = $spriteCfg;
        }

        if (! method_exists($this->client, 'createSprite') || ! method_exists($this->client, 'getSprite')) {
            throw new RuntimeException('Sprites client does not expose createSprite/getSprite');
        }
        try {
            $sprite = $this->client->createSprite($name, $createOpts);
        } catch (Throwable $error) {
            if (preg_match('/already exists/i', $error->getMessage()) !== 1) {
                throw $error;
            }
            $this->log('info', 'Adopting existing sprite', ['name' => $name]);
            $sprite = $this->client->getSprite($name);
        }

        if (! is_object($sprite)) {
            throw new RuntimeException('Sprites client createSprite() did not return a sprite object');
        }

        $this->applyCreationPolicies($sprite, $env);
        $spriteStatus = property_exists($sprite, 'status') && is_string($sprite->status) ? $sprite->status : 'running';

        return new FlyioSpriteSandbox($this, $sprite, self::mapSpriteStatus($spriteStatus));
    }

    public function get(string $id): ?FlyioSpriteSandbox
    {
        if (! method_exists($this->client, 'getSprite')) {
            throw new RuntimeException('Sprites client does not expose getSprite');
        }
        try {
            $sprite = $this->client->getSprite($id);
            if (! is_object($sprite)) {
                return null;
            }
            $status = property_exists($sprite, 'status') && is_string($sprite->status) ? $sprite->status : null;

            return new FlyioSpriteSandbox($this, $sprite, self::mapSpriteStatus($status));
        } catch (Throwable $error) {
            if (self::isNotFound($error)) {
                return null;
            }
            throw $error;
        }
    }

    /**
     * @return list<FlyioSpriteSandbox>
     */
    public function list(string $userId = ''): array
    {
        unset($userId);
        if (! method_exists($this->client, 'listSprites') || ! method_exists($this->client, 'sprite')) {
            throw new RuntimeException('Sprites client does not expose listSprites/sprite');
        }
        $out = [];
        $continuationToken = null;
        do {
            $opts = ['prefix' => $this->prefix, 'maxResults' => 50];
            if ($continuationToken !== null) {
                $opts['continuationToken'] = $continuationToken;
            }
            $page = $this->client->listSprites($opts);
            $sprites = is_array($page) && is_array($page['sprites'] ?? null) ? $page['sprites'] : [];
            foreach ($sprites as $info) {
                if (! is_array($info) || ! is_string($info['name'] ?? null)) {
                    continue;
                }
                $sprite = $this->client->sprite($info['name']);
                if (! is_object($sprite)) {
                    continue;
                }
                $status = is_string($info['status'] ?? null) ? $info['status'] : null;
                $out[] = new FlyioSpriteSandbox($this, $sprite, self::mapSpriteStatus($status));
            }
            $hasMore = is_array($page) && ($page['hasMore'] ?? false) === true;
            $nextToken = is_array($page) && is_string($page['nextContinuationToken'] ?? null) && $page['nextContinuationToken'] !== ''
                ? $page['nextContinuationToken']
                : null;
            $continuationToken = $hasMore ? $nextToken : null;
        } while ($continuationToken !== null);

        return $out;
    }

    public function destroy(string $id): void
    {
        if (! method_exists($this->client, 'deleteSprite')) {
            throw new RuntimeException('Sprites client does not expose deleteSprite');
        }
        try {
            $this->client->deleteSprite($id);
        } catch (Throwable $error) {
            if (! self::isNotFound($error)) {
                throw $error;
            }
        }
    }

    /**
     * @return array{state: 'filtered'|'open'|'inconclusive', detail: string, remediation?: string}
     */
    public function verifyEgress(): array
    {
        $probeName = $this->prefix.'egress-probe-'.base_convert((string) ((int) (microtime(true) * 1000)), 10, 36);
        $rules = is_array($this->config['defaultNetworkRules'] ?? null) ? $this->config['defaultNetworkRules'] : [];
        $allowDomain = null;
        foreach ($rules as $rule) {
            if (is_array($rule) && ($rule['action'] ?? null) === 'allow' && is_string($rule['domain'] ?? null) && $rule['domain'] !== '') {
                $allowDomain = $rule['domain'];
                break;
            }
        }

        $sprite = null;
        try {
            if (! method_exists($this->client, 'createSprite')) {
                throw new RuntimeException('Sprites client does not expose createSprite');
            }
            $created = $this->client->createSprite($probeName, [
                'urlSettings' => ['auth' => 'sprite'],
                'waitForCapacity' => true,
            ]);
            if (! is_object($created)) {
                throw new RuntimeException('Sprites client did not return a probe sprite');
            }
            $sprite = $created;

            if ($rules !== [] && method_exists($sprite, 'updateNetworkPolicy')) {
                $sprite->updateNetworkPolicy(['rules' => $rules]);
            }

            $canary = 'example.com';
            $probe = static function (string $host) use ($sprite): bool {
                if (! method_exists($sprite, 'execFile')) {
                    throw new RuntimeException('Probe sprite does not expose execFile');
                }
                $res = $sprite->execFile(
                    'sh',
                    [
                        '-c',
                        sprintf(
                            'curl -sI --max-time %d https://%s > /dev/null && echo OK || echo BLOCKED',
                            self::EGRESS_PROBE_TIMEOUT_SECONDS,
                            $host,
                        ),
                    ],
                    ['timeout' => (self::EGRESS_PROBE_TIMEOUT_SECONDS + 5) * 1000],
                );
                $stdout = is_array($res) && is_string($res['stdout'] ?? null)
                    ? $res['stdout']
                    : (is_object($res) && property_exists($res, 'stdout') && is_string($res->stdout) ? $res->stdout : '');

                return str_contains($stdout, 'OK');
            };

            $canaryReachable = $probe($canary);
            $propagationMs = is_int($this->config['egressPropagationMs'] ?? null)
                ? $this->config['egressPropagationMs']
                : self::EGRESS_POLICY_PROPAGATION_MS;
            if ($allowDomain !== null && $canaryReachable && $propagationMs > 0) {
                $deadline = microtime(true) + ($propagationMs / 1000.0);
                while ($canaryReachable && microtime(true) < $deadline) {
                    if ($this->sleepHook !== null) {
                        ($this->sleepHook)(self::EGRESS_POLICY_POLL_MS);
                    } else {
                        usleep(self::EGRESS_POLICY_POLL_MS * 1000);
                    }
                    $canaryReachable = $probe($canary);
                }
            }

            if ($allowDomain === null) {
                if ($canaryReachable) {
                    return [
                        'state' => 'open',
                        'detail' => "No defaultNetworkRules are configured and a fresh sprite reached https://{$canary} — sprite egress is unrestricted.",
                        'remediation' => 'Set SpritesConfig.defaultNetworkRules to an allow-list of the domains sandboxes need.',
                    ];
                }

                return [
                    'state' => 'inconclusive',
                    'detail' => "The canary probe to https://{$canary} failed with no policy configured — that is indistinguishable from the canary being unreachable.",
                ];
            }

            $allowedReachable = $probe($allowDomain);
            if ($allowedReachable && ! $canaryReachable) {
                return [
                    'state' => 'filtered',
                    'detail' => "Sprite network policy enforced: {$allowDomain} connected and the non-allowlisted canary {$canary} was denied.",
                ];
            }
            if ($canaryReachable) {
                return [
                    'state' => 'open',
                    'detail' => "The non-allowlisted canary {$canary} was reachable despite the configured policy.",
                    'remediation' => 'Check the sprite network policy rules and their propagation.',
                ];
            }

            return [
                'state' => 'inconclusive',
                'detail' => "Both the allowed target {$allowDomain} and the canary failed — the probe cannot distinguish filtering from the sprite having no egress at all.",
            ];
        } catch (Throwable $error) {
            return [
                'state' => 'inconclusive',
                'detail' => 'The Sprites egress probe could not run: '.$error->getMessage(),
                'remediation' => 'Check that SPRITE_TOKEN can create sprites and that the organization has capacity.',
            ];
        } finally {
            if ($sprite !== null && method_exists($this->client, 'deleteSprite')) {
                try {
                    $this->client->deleteSprite($probeName);
                } catch (Throwable $error) {
                    $this->log('warning', 'Failed to delete egress probe sprite', ['probeName' => $probeName, 'error' => $error->getMessage()]);
                }
            }
        }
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

    /**
     * @param  array<string, string>  $env
     */
    private function applyCreationPolicies(object $sprite, array $env): void
    {
        $extraHosts = is_array($this->config['extraViteAllowedHosts'] ?? null) ? $this->config['extraViteAllowedHosts'] : [];
        $viteHosts = [self::SPRITES_URL_SUFFIX];
        foreach ($extraHosts as $host) {
            if (is_string($host) && $host !== '') {
                $viteHosts[] = $host;
            }
        }

        $shimRequire = '--require '.self::SPRITES_ACCESS_SHIM_PATH;
        $callerNodeOptions = trim($env['NODE_OPTIONS'] ?? '');
        $nodeOptions = str_contains($callerNodeOptions, self::SPRITES_ACCESS_SHIM_PATH)
            ? $callerNodeOptions
            : trim(($callerNodeOptions !== '' ? $callerNodeOptions.' ' : '').$shimRequire);

        $platformEnv = array_merge($env, [
            'VITE_ALLOWED_HOSTS' => implode(',', $viteHosts),
            'NODE_OPTIONS' => $nodeOptions,
        ]);

        $shimB64 = base64_encode(self::SPRITES_ACCESS_SHIM_SOURCE);
        $envContent = self::renderPlatformEnv($platformEnv);
        $envB64 = base64_encode($envContent);

        if (! method_exists($sprite, 'execFile')) {
            throw new RuntimeException('Sprite does not expose execFile');
        }
        try {
            $res = $sprite->execFile('sh', [
                '-c',
                'mkdir -p /etc/mol'
                    ." && printf %s '{$shimB64}' | base64 -d > ".self::SPRITES_ACCESS_SHIM_PATH
                    ." && printf %s '{$envB64}' | base64 -d > /etc/mol/env",
            ]);
            $norm = FlyioSpriteSandbox::normalizeExecResult($res);
        } catch (Throwable $error) {
            $extracted = FlyioSpriteSandbox::extractExecErrorResult($error);
            if ($extracted === null) {
                throw $error;
            }
            $norm = $extracted;
        }

        if ($norm['exitCode'] !== 0) {
            throw new RuntimeException(sprintf('Writing the /etc/mol platform files failed: %s', $norm['stderr']));
        }

        $rules = is_array($this->config['defaultNetworkRules'] ?? null) ? $this->config['defaultNetworkRules'] : [];
        if ($rules !== [] && method_exists($sprite, 'updateNetworkPolicy')) {
            $sprite->updateNetworkPolicy(['rules' => $rules]);
        }
    }

    /**
     * @param  array<string, string>  $env
     */
    private static function assertEnvNames(array $env): void
    {
        foreach (array_keys($env) as $name) {
            if (preg_match(self::ENV_NAME_PATTERN, $name) !== 1) {
                throw new RuntimeException(
                    sprintf('Invalid environment variable name "%s" — must match [A-Za-z_][A-Za-z0-9_]*.', $name),
                );
            }
        }
    }

    private static function isNotFound(Throwable $error): bool
    {
        if ($error->getCode() === 404) {
            return true;
        }
        if (property_exists($error, 'statusCode') && $error->statusCode === 404) {
            return true;
        }
        if (property_exists($error, 'status') && $error->status === 404) {
            return true;
        }

        return false;
    }

    /**
     * @return array<string, mixed>|null
     */
    private static function getServiceOrNull(object $sprite, string $name): ?array
    {
        if (! method_exists($sprite, 'getService')) {
            return null;
        }
        try {
            $res = $sprite->getService($name);

            return is_array($res) ? $res : null;
        } catch (Throwable $error) {
            if (preg_match('/not found/i', $error->getMessage()) === 1) {
                return null;
            }
            throw $error;
        }
    }

    /**
     * @param  array<string, mixed>|null  $definition
     * @param  array{
     *   name: string,
     *   cmd: string,
     *   args: list<string>,
     *   dir?: string,
     *   env?: array<string, string>,
     *   httpPort?: int
     * }  $desired
     */
    private static function matchesServiceDefinition(?array $definition, array $desired): bool
    {
        if ($definition === null) {
            return false;
        }
        if (
            ($definition['cmd'] ?? null) !== $desired['cmd']
            || json_encode($definition['args'] ?? null) !== json_encode($desired['args'])
            || ($definition['dir'] ?? '') !== ($desired['dir'] ?? '')
            || (array_key_exists('httpPort', $desired) && ($definition['httpPort'] ?? null) !== $desired['httpPort'])
        ) {
            return false;
        }
        if (! array_key_exists('env', $desired)) {
            return true;
        }
        $currentEnv = is_array($definition['env'] ?? null) ? $definition['env'] : [];
        if (count($currentEnv) !== count($desired['env'])) {
            return false;
        }
        foreach ($desired['env'] as $k => $v) {
            if (! array_key_exists($k, $currentEnv) || $currentEnv[$k] !== $v) {
                return false;
            }
        }

        return true;
    }
}

/**
 * Guzzle-backed default Sprites HTTP client used when no SDK client override is injected.
 *
 * @internal
 */
final class SpritesHttpClient
{
    public function __construct(
        private readonly ClientInterface $http,
        private readonly string $token,
        private readonly int $timeoutMs = 30_000,
    ) {}

    public function sprite(string $name, ?string $url = null, ?string $status = null): object
    {
        return new SpritesHttpSprite($this->http, $this->token, $this->timeoutMs, $name, $url, $status);
    }

    /**
     * @param  array<string, mixed>  $options
     */
    public function createSprite(string $name, array $options = []): object
    {
        $body = array_merge($options, ['name' => $name]);
        $data = $this->request('POST', '/v1/sprites', $body);
        $url = is_array($data) && is_string($data['url'] ?? null) ? $data['url'] : "https://{$name}.sprites.app";
        $status = is_array($data) && is_string($data['status'] ?? null) ? $data['status'] : 'running';

        return $this->sprite($name, $url, $status);
    }

    public function getSprite(string $name): object
    {
        $data = $this->request('GET', '/v1/sprites/'.rawurlencode($name));
        $url = is_array($data) && is_string($data['url'] ?? null) ? $data['url'] : "https://{$name}.sprites.app";
        $status = is_array($data) && is_string($data['status'] ?? null) ? $data['status'] : 'running';

        return $this->sprite($name, $url, $status);
    }

    /**
     * @param  array{prefix?: string, maxResults?: int, continuationToken?: string}  $options
     * @return array{sprites: list<array{name: string, status?: string}>, hasMore: bool, nextContinuationToken?: string}
     */
    public function listSprites(array $options = []): array
    {
        $params = [];
        if (isset($options['prefix'])) {
            $params['prefix'] = $options['prefix'];
        }
        if (isset($options['maxResults'])) {
            $params['max_results'] = (string) $options['maxResults'];
        }
        if (isset($options['continuationToken'])) {
            $params['continuation_token'] = $options['continuationToken'];
        }
        $path = '/v1/sprites'.($params !== [] ? '?'.http_build_query($params) : '');
        $data = $this->request('GET', $path);
        $raw = is_array($data) && is_array($data['sprites'] ?? null) ? $data['sprites'] : [];
        $sprites = [];
        foreach ($raw as $row) {
            if (is_array($row) && is_string($row['name'] ?? null)) {
                $item = ['name' => $row['name']];
                if (is_string($row['status'] ?? null)) {
                    $item['status'] = $row['status'];
                }
                $sprites[] = $item;
            }
        }
        $out = [
            'sprites' => $sprites,
            'hasMore' => is_array($data) && ($data['has_more'] ?? $data['hasMore'] ?? false) === true,
        ];
        if (is_array($data) && is_string($data['next_continuation_token'] ?? $data['nextContinuationToken'] ?? null)) {
            $out['nextContinuationToken'] = (string) ($data['next_continuation_token'] ?? $data['nextContinuationToken']);
        }

        return $out;
    }

    public function deleteSprite(string $name): void
    {
        $this->request('DELETE', '/v1/sprites/'.rawurlencode($name));
    }

    /**
     * @param  array<string, mixed>|null  $body
     */
    private function request(string $method, string $path, ?array $body = null): mixed
    {
        $opts = [
            'timeout' => max(1.0, $this->timeoutMs / 1000.0),
            'headers' => ['Authorization' => "Bearer {$this->token}"],
        ];
        if ($body !== null) {
            $opts['headers']['Content-Type'] = 'application/json';
            $opts['body'] = json_encode($body, JSON_THROW_ON_ERROR);
        }
        try {
            $response = $this->http->request($method, $path, $opts);
        } catch (GuzzleException $e) {
            throw new RuntimeException($e->getMessage(), 0, $e);
        }
        $status = $response->getStatusCode();
        $text = (string) $response->getBody();
        if ($status >= 400) {
            throw new RuntimeException("Sprites API {$method} {$path}: {$status} {$text}", $status);
        }
        if ($text === '') {
            return null;
        }
        $decoded = json_decode($text, true);

        return json_last_error() === JSON_ERROR_NONE ? $decoded : $text;
    }
}

/**
 * @internal
 */
final class SpritesHttpSprite
{
    public function __construct(
        private readonly ClientInterface $http,
        private readonly string $token,
        private readonly int $timeoutMs,
        public readonly string $name,
        public ?string $url = null,
        public ?string $status = null,
    ) {}

    /**
     * @param  list<string>  $args
     * @param  array{cwd?: string, env?: array<string, string>, timeout?: int}  $options
     * @return array{stdout: string, stderr: string, exitCode: int}
     */
    public function execFile(string $file, array $args, array $options = []): array
    {
        $body = array_merge($options, ['cmd' => array_merge([$file], $args)]);
        $res = $this->request('POST', '/v1/sprites/'.rawurlencode($this->name).'/exec', $body);

        return FlyioSpriteSandbox::normalizeExecResult($res);
    }

    /**
     * @param  array<string, mixed>  $policy
     */
    public function updateNetworkPolicy(array $policy): void
    {
        $this->request('POST', '/v1/sprites/'.rawurlencode($this->name).'/policy/network', $policy);
    }

    /**
     * @param  array<string, mixed>  $policy
     */
    public function updateResourcesPolicy(array $policy): void
    {
        $this->request('POST', '/v1/sprites/'.rawurlencode($this->name).'/policy/resources', $policy);
    }

    /**
     * @param  array<string, mixed>|null  $body
     */
    private function request(string $method, string $path, ?array $body = null): mixed
    {
        $opts = [
            'timeout' => max(1.0, $this->timeoutMs / 1000.0),
            'headers' => ['Authorization' => "Bearer {$this->token}"],
        ];
        if ($body !== null) {
            $opts['headers']['Content-Type'] = 'application/json';
            $opts['body'] = json_encode($body, JSON_THROW_ON_ERROR);
        }
        try {
            $response = $this->http->request($method, $path, $opts);
        } catch (GuzzleException $e) {
            throw new RuntimeException($e->getMessage(), 0, $e);
        }
        $status = $response->getStatusCode();
        $text = (string) $response->getBody();
        if ($status >= 400) {
            throw new RuntimeException("Sprites API {$method} {$path}: {$status} {$text}", $status);
        }
        if ($text === '') {
            return null;
        }
        $decoded = json_decode($text, true);

        return json_last_error() === JSON_ERROR_NONE ? $decoded : $text;
    }
}
