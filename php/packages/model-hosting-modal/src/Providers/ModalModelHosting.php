<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\ConfigurationError;
use Molecule\Core\ModelHosting;
use RuntimeException;
use stdClass;
use Symfony\Component\Process\Process;
use Throwable;

final class ModalModelHosting
{
    public const string FUNCTION_NAME = 'serve';

    /** @var list<array{id:string,vramGb:int}> */
    public const array GPUS = [
        ['id' => 'T4', 'vramGb' => 16],
        ['id' => 'L4', 'vramGb' => 24],
        ['id' => 'A10', 'vramGb' => 24],
        ['id' => 'A100-40GB', 'vramGb' => 40],
        ['id' => 'L40S', 'vramGb' => 48],
        ['id' => 'A100-80GB', 'vramGb' => 80],
        ['id' => 'H100', 'vramGb' => 80],
        ['id' => 'H200', 'vramGb' => 141],
        ['id' => 'B200', 'vramGb' => 180],
    ];

    /** @var array{accelerators:list<string>,regions:list<string>,scaleToZero:bool,idleTimeoutRange:array{0:int,1:int},platformAuth:bool,coldStartHint:string} */
    public const array CAPABILITIES = [
        'accelerators' => ['cpu', 'T4', 'L4', 'A10', 'A100-40GB', 'L40S', 'A100-80GB', 'H100', 'H200', 'B200'],
        'regions' => ['us', 'eu'],
        'scaleToZero' => true,
        'idleTimeoutRange' => [2, 1200],
        'platformAuth' => true,
        'coldStartHint' => '"Containers boot in about one second", plus the model load',
    ];

    /** @var array{gpusPerSecond:array<string,float>,cpuPerCoreSecond:float,memoryPerGiBSecond:float} */
    public const array PRICES = [
        'gpusPerSecond' => ['T4' => 0.000164, 'L4' => 0.000222],
        'cpuPerCoreSecond' => 0.0000131,
        'memoryPerGiBSecond' => 0.00000222 / 3600,
    ];

    private const int DEFAULT_TIMEOUT_MS = 900_000;

    public readonly string $name;

    /** @var array{accelerators:list<string>,regions:list<string>,scaleToZero:bool,idleTimeoutRange:array{0:int,1:int},platformAuth:bool,coldStartHint:string} */
    public readonly array $capabilities;

    /** @var array<string,mixed> */
    private array $config;

    /** @var Closure(string, list<string>, array{env:array<string,string>,cwd?:string,input?:string}): array{code:?int,stdout:string,stderr:string} */
    private Closure $runner;

    private ClientInterface $http;

    /** @var array<string,array{region:string,accelerator:array<string,mixed>,scaling:array<string,mixed>,access?:string}> */
    private array $deployed = [];

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], ?ClientInterface $http = null)
    {
        $this->name = 'modal';
        $this->capabilities = self::CAPABILITIES;
        $this->config = $config;
        $this->http = $http ?? new Client;
        if (isset($config['runner']) && is_callable($config['runner'])) {
            $this->runner = Closure::fromCallable($config['runner']);
        } else {
            $this->runner = static function (string $bin, array $args, array $opts): array {
                $process = new Process(
                    [$bin, ...$args],
                    $opts['cwd'] ?? null,
                    $opts['env'],
                    $opts['input'] ?? null,
                    900.0,
                );
                $code = $process->run();

                return [
                    'code' => $code,
                    'stdout' => $process->getOutput(),
                    'stderr' => $process->getErrorOutput(),
                ];
            };
        }
    }

    public static function toPython(mixed $value): string
    {
        if ($value === null) {
            return 'None';
        }
        if ($value === true) {
            return 'True';
        }
        if ($value === false) {
            return 'False';
        }
        if (is_int($value)) {
            return (string) $value;
        }
        if (is_float($value)) {
            return is_finite($value) ? (string) $value : 'None';
        }
        if (is_string($value)) {
            return json_encode($value, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        }
        if ($value instanceof stdClass) {
            $entries = [];
            foreach (get_object_vars($value) as $k => $v) {
                $entries[] = json_encode((string) $k, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE).': '.self::toPython($v);
            }

            return '{'.implode(', ', $entries).'}';
        }
        if (is_array($value)) {
            if (array_is_list($value)) {
                return '['.implode(', ', array_map(self::toPython(...), $value)).']';
            }
            $entries = [];
            foreach ($value as $k => $v) {
                $entries[] = json_encode((string) $k, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE).': '.self::toPython($v);
            }

            return '{'.implode(', ', $entries).'}';
        }

        return 'None';
    }

    /** @param array<string,mixed> $spec */
    public static function gpuFor(array $spec): ?string
    {
        $a = is_array($spec['accelerator'] ?? null) ? $spec['accelerator'] : [];
        if (($a['kind'] ?? null) === 'cpu') {
            return null;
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
        throw new RuntimeException("model-hosting (modal): no GPU with \u{2265} {$rendered} GB");
    }

    /**
     * @param  array<string,mixed>  $spec
     * @return array<string,string>
     */
    public static function modalSecretEnvironment(array $spec): array
    {
        $secretEnv = is_array($spec['secretEnv'] ?? null) ? $spec['secretEnv'] : [];
        $out = [];
        $idx = 0;
        foreach ($secretEnv as $value) {
            $out["MOLECULE_MODAL_SECRET_{$idx}"] = (string) $value;
            $idx++;
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $spec
     * @param  array{addPython?:string|null,startupTimeoutSeconds:int}  $opts
     */
    public static function appSource(array $spec, array $opts): string
    {
        $command = is_array($spec['command'] ?? null) ? array_values($spec['command']) : [];
        if ($command === []) {
            throw new RuntimeException(
                "model-hosting (modal): `command` is required \u{2014} Modal starts the server from a Python function, not the image entrypoint",
            );
        }
        $gpu = self::gpuFor($spec);
        $secretEnv = is_array($spec['secretEnv'] ?? null) ? $spec['secretEnv'] : [];
        $secretKeys = array_map(static fn (int|string $k): string => (string) $k, array_keys($secretEnv));

        /** @var array<string,mixed> $scaling */
        $scaling = is_array($spec['scaling'] ?? null) ? $spec['scaling'] : [];
        $fn = [
            'min_containers' => (int) ($scaling['minInstances'] ?? 0),
            'max_containers' => (int) ($scaling['maxInstances'] ?? 1),
            'scaledown_window' => (int) ($scaling['idleTimeoutSeconds'] ?? 60),
            'timeout' => 86400,
        ];

        $kwargs = ['image=image'];
        if ($gpu !== null) {
            $kwargs[] = 'gpu='.self::toPython($gpu);
        }
        if (! empty($spec['cpu'])) {
            $kwargs[] = 'cpu='.self::toPython($spec['cpu']);
        }
        if (! empty($spec['memoryMb'])) {
            $kwargs[] = 'memory='.self::toPython($spec['memoryMb']);
        }
        foreach ($fn as $k => $v) {
            $kwargs[] = "{$k}=".self::toPython($v);
        }
        $region = is_string($spec['region'] ?? null) ? $spec['region'] : '';
        if ($region === 'us' || $region === 'eu' || preg_match('/^[a-z]+-[a-z]+-?\d*$/D', $region) === 1) {
            $kwargs[] = 'region='.self::toPython($region);
        }
        if ($secretKeys !== []) {
            $pairs = [];
            foreach ($secretKeys as $index => $key) {
                $pairs[] = self::toPython($key).': os.environ["MOLECULE_MODAL_SECRET_'.$index.'"]';
            }
            $kwargs[] = 'secrets=[modal.Secret.from_dict({'.implode(', ', $pairs).'})]';
        }

        $addPython = isset($opts['addPython']) && $opts['addPython'] !== '' ? ', add_python='.self::toPython($opts['addPython']) : '';
        $envDict = is_array($spec['env'] ?? null) && $spec['env'] !== [] ? $spec['env'] : new stdClass;

        $lines = [
            "# Generated by @molecule/api-model-hosting-modal \u{2014} edits are overwritten on the next deploy.",
            'import os',
            'import subprocess',
            '',
            'import modal',
            '',
            'image = modal.Image.from_registry('.self::toPython((string) ($spec['image'] ?? '')).$addPython.').env('.self::toPython($envDict).')',
            'app = modal.App('.self::toPython((string) ($spec['name'] ?? '')).')',
            '',
            '',
            '@app.function('.implode(', ', $kwargs).')',
        ];
        if (! empty($scaling['concurrency'])) {
            $lines[] = '@modal.concurrent(max_inputs='.self::toPython($scaling['concurrency']).')';
        }
        $port = (int) ($spec['port'] ?? 0);
        $lines[] = '@modal.web_server('.$port.', startup_timeout='.$opts['startupTimeoutSeconds'].', label='.self::toPython((string) ($spec['name'] ?? '')).', requires_proxy_auth='.self::toPython(($spec['access'] ?? null) === 'private').')';
        $lines[] = 'def serve():';
        $lines[] = '    subprocess.Popen('.self::toPython(array_map(static fn (mixed $c): string => (string) $c, $command)).')';
        $lines[] = '';

        return implode("\n", $lines);
    }

    /** @param array{workspace?:string|null,environmentSuffix?:string|null} $cfg */
    public static function endpointUrl(array $cfg, string $label): string
    {
        $workspace = $cfg['workspace'] ?? null;
        if ($workspace === null || $workspace === '') {
            return '';
        }
        $suffix = isset($cfg['environmentSuffix']) && $cfg['environmentSuffix'] !== '' ? $cfg['environmentSuffix'] : null;
        $pattern = '/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iD';
        foreach ([$workspace, $suffix ?? 'default', $label] as $part) {
            if (preg_match($pattern, $part) !== 1) {
                throw new RuntimeException('model-hosting (modal): endpoint URL components must be DNS labels');
            }
        }
        $source = $suffix !== null ? "{$workspace}-{$suffix}" : $workspace;

        return "https://{$source}--{$label}.modal.run";
    }

    public static function regionMultiplier(string $region): float
    {
        return ($region === 'us' || $region === 'eu') ? 1.15 : 1.75;
    }

    /**
     * @param  array<string,mixed>  $row
     * @param  array{workspace?:string|null,environmentSuffix?:string|null}  $cfg
     * @return array<string,mixed>|null
     */
    public static function fromAppRow(array $row, array $cfg): ?array
    {
        $name = is_string($row['description'] ?? null) ? $row['description'] : '';
        if ($name === '' || ($row['state'] ?? null) !== 'deployed') {
            return null;
        }
        $out = [
            'id' => $name,
            'name' => $name,
            'provider' => 'modal',
            'url' => self::endpointUrl($cfg, $name),
            'status' => 'ready',
            'region' => '',
            'accelerator' => ['kind' => 'cpu'],
            'scaling' => ['minInstances' => 0, 'maxInstances' => 1, 'idleTimeoutSeconds' => 60],
        ];
        if (is_string($row['created_at'] ?? null) && $row['created_at'] !== '') {
            $out['createdAt'] = $row['created_at'];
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
        $this->credentials();
        $workspace = $this->workspace();
        $cfg = $this->resolved();
        $name = (string) ($spec['name'] ?? '');
        $url = self::endpointUrl(['workspace' => $workspace, 'environmentSuffix' => $cfg['environmentSuffix']], $name);

        if (($spec['access'] ?? null) === 'private' && ! ($cfg['proxyTokenId'] !== null && $cfg['proxyTokenSecret'] !== null)) {
            throw new ConfigurationError('MODAL_PROXY_TOKEN_ID / MODAL_PROXY_TOKEN_SECRET is not set — Modal model hosting (proxy auth — a private endpoint refuses calls without it) is disabled.');
        }

        $source = self::appSource($spec, [
            'addPython' => $cfg['addPython'],
            'startupTimeoutSeconds' => $cfg['startupTimeoutSeconds'],
        ]);

        $dir = sys_get_temp_dir().'/mol-model-hosting-modal-'.bin2hex(random_bytes(6));
        mkdir($dir, 0700, true);
        try {
            $appPath = $dir.'/app.py';
            file_put_contents($appPath, $source);
            @chmod($appPath, 0600);
            if (is_callable($opts['log'] ?? null)) {
                ($opts['log'])("modal: deploying {$name}");
            }
            $r = ($this->runner)($cfg['modalBin'], ['deploy', 'app.py'], [
                'env' => array_merge($this->commandEnv($cfg), self::modalSecretEnvironment($spec)),
                'cwd' => $dir,
            ]);
            if ($r['code'] !== 0) {
                $codeStr = $r['code'] === null ? 'null' : (string) $r['code'];
                throw new RuntimeException("model-hosting (modal): deploy of \"{$name}\" failed (exit {$codeStr})");
            }
        } finally {
            @unlink($dir.'/app.py');
            @rmdir($dir);
        }

        $this->deployed[$name] = [
            'region' => (string) ($spec['region'] ?? ''),
            'accelerator' => is_array($spec['accelerator'] ?? null) ? $spec['accelerator'] : ['kind' => 'cpu'],
            'scaling' => is_array($spec['scaling'] ?? null) ? $spec['scaling'] : [],
            'access' => is_string($spec['access'] ?? null) ? $spec['access'] : 'public',
        ];

        return $this->waitHealthy($spec, $url, $opts);
    }

    /** @return array<string,mixed>|null */
    public function get(string $id): ?array
    {
        $this->credentials();
        $rows = $this->listApps();
        $cfg = $this->resolved();
        foreach ($rows as $row) {
            if (($row['description'] ?? null) === $id) {
                $ep = self::fromAppRow($row, $cfg);
                if ($ep === null) {
                    return null;
                }
                if (isset($this->deployed[$id])) {
                    $d = $this->deployed[$id];

                    return array_merge($ep, [
                        'region' => $d['region'],
                        'accelerator' => $d['accelerator'],
                        'scaling' => $d['scaling'],
                    ]);
                }

                return $ep;
            }
        }

        return null;
    }

    /** @return list<array<string,mixed>> */
    public function list(): array
    {
        $this->credentials();
        $rows = $this->listApps();
        $cfg = $this->resolved();
        $out = [];
        foreach ($rows as $row) {
            $ep = self::fromAppRow($row, $cfg);
            if ($ep === null) {
                continue;
            }
            $epName = (string) $ep['name'];
            if (isset($this->deployed[$epName])) {
                $d = $this->deployed[$epName];
                $ep = array_merge($ep, [
                    'region' => $d['region'],
                    'accelerator' => $d['accelerator'],
                    'scaling' => $d['scaling'],
                ]);
            }
            $out[] = $ep;
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $scaling
     * @return array<string,mixed>
     */
    public function scale(string $id, array $scaling): array
    {
        if (array_key_exists('concurrency', $scaling) && $scaling['concurrency'] !== null) {
            throw new RuntimeException(
                "model-hosting (modal): per-instance concurrency is set at deploy time (@modal.concurrent) \u{2014} deploy the endpoint again to change it",
            );
        }
        $this->credentials();
        $min = $scaling['minInstances'] ?? null;
        $max = $scaling['maxInstances'] ?? null;
        $idle = $scaling['idleTimeoutSeconds'] ?? null;
        if (
            ! is_numeric($min) || ! is_numeric($max) || ! is_numeric($idle)
            || ! is_finite((float) $min) || ! is_finite((float) $max) || ! is_finite((float) $idle)
            || $min < 0 || $max < 1 || $min > $max || $idle < 2 || $idle > 1200
        ) {
            throw new RuntimeException('model-hosting (modal): invalid autoscaler bounds');
        }
        $ep = $this->get($id);
        if ($ep === null) {
            throw new RuntimeException("model-hosting (modal): no endpoint {$id}");
        }

        $cfg = $this->resolved();
        $appLit = json_encode($id, JSON_THROW_ON_ERROR);
        $fnLit = json_encode(self::FUNCTION_NAME, JSON_THROW_ON_ERROR);
        $minInt = (int) $min;
        $maxInt = (int) $max;
        $idleInt = (int) $idle;
        $expr = "import modal; f = modal.Function.from_name({$appLit}, {$fnLit}); f.update_autoscaler(min_containers={$minInt}, max_containers={$maxInt}, scaledown_window={$idleInt})";
        $r = ($this->runner)($cfg['pythonBin'], ['-c', $expr], ['env' => $this->commandEnv($cfg)]);
        if ($r['code'] !== 0) {
            $codeStr = $r['code'] === null ? 'null' : (string) $r['code'];
            throw new RuntimeException("model-hosting (modal): scaling \"{$id}\" failed (exit {$codeStr})");
        }

        $prevAccess = $this->deployed[$id]['access'] ?? null;
        $entry = [
            'region' => (string) ($ep['region'] ?? ''),
            'accelerator' => is_array($ep['accelerator'] ?? null) ? $ep['accelerator'] : ['kind' => 'cpu'],
            'scaling' => $scaling,
        ];
        if ($prevAccess !== null) {
            $entry['access'] = $prevAccess;
        }
        $this->deployed[$id] = $entry;

        return array_merge($ep, ['scaling' => $scaling]);
    }

    public function remove(string $id): void
    {
        $this->credentials();
        $cfg = $this->resolved();
        $r = ($this->runner)($cfg['modalBin'], ['app', 'stop', '--yes', '--', $id], ['env' => $this->commandEnv($cfg)]);
        if ($r['code'] !== 0 && preg_match('/not found|already stopped|no app/i', $r['stderr'].$r['stdout']) !== 1) {
            $codeStr = $r['code'] === null ? 'null' : (string) $r['code'];
            throw new RuntimeException("model-hosting (modal): stopping \"{$id}\" failed (exit {$codeStr})");
        }
        unset($this->deployed[$id]);
    }

    /** @return array<string,string> */
    public function authHeaders(string $id): array
    {
        $cfg = $this->resolved();
        $access = $this->deployed[$id]['access'] ?? null;
        if ($access === 'public') {
            return [];
        }
        if ($cfg['proxyTokenId'] !== null && $cfg['proxyTokenSecret'] !== null) {
            return ['Modal-Key' => $cfg['proxyTokenId'], 'Modal-Secret' => $cfg['proxyTokenSecret']];
        }
        if ($access === 'private') {
            throw new ConfigurationError('MODAL_PROXY_TOKEN_ID / MODAL_PROXY_TOKEN_SECRET is not set — Modal model hosting (proxy auth — a private endpoint refuses calls without it) is disabled.');
        }

        return [];
    }

    /**
     * @param  array<string,mixed>  $spec
     * @param  array{busyMsPerRequest:int|float,requestsPerDay:int|float}  $load
     * @return array{currency:string,monthly:float,basis:list<array{item:string,unitPrice:float,unit:string,source:string,verifiedAt:string}>}
     */
    public function estimate(array $spec, array $load): array
    {
        $basis = [];
        $region = (string) ($spec['region'] ?? '');
        $mult = self::regionMultiplier($region);
        $src = 'modal.com/pricing, verified 2026-09-30';
        $perSecond = 0.0;

        $accel = is_array($spec['accelerator'] ?? null) ? $spec['accelerator'] : [];
        if (($accel['kind'] ?? null) === 'gpu') {
            $gpu = is_string($accel['model'] ?? null) && $accel['model'] !== '' ? $accel['model'] : (self::gpuFor($spec) ?? '');
            $price = self::PRICES['gpusPerSecond'][$gpu] ?? null;
            if ($price === null) {
                throw new RuntimeException(
                    "model-hosting (modal): no verified list price for GPU \"{$gpu}\" \u{2014} price it on modal.com/pricing before estimating",
                );
            }
            $perSecond += $price;
            $basis[] = [
                'item' => "GPU {$gpu}",
                'unitPrice' => $price,
                'unit' => 'USD/second',
                'source' => $src,
                'verifiedAt' => '2026-09-30',
            ];
        } else {
            $cores = is_numeric($spec['cpu'] ?? null) ? (float) $spec['cpu'] : 2.0;
            $coresLabel = floor($cores) === $cores ? (string) (int) $cores : (string) $cores;
            $perSecond += $cores * self::PRICES['cpuPerCoreSecond'];
            $basis[] = [
                'item' => "{$coresLabel} CPU core(s)",
                'unitPrice' => self::PRICES['cpuPerCoreSecond'],
                'unit' => 'USD/core-second',
                'source' => $src,
                'verifiedAt' => '2026-09-30',
            ];
        }

        $gib = (is_numeric($spec['memoryMb'] ?? null) ? (float) $spec['memoryMb'] : 4096.0) / 1024.0;
        $gibLabel = floor($gib) === $gib ? (string) (int) $gib : (string) $gib;
        $perSecond += $gib * self::PRICES['memoryPerGiBSecond'];
        $basis[] = [
            'item' => "{$gibLabel} GiB memory",
            'unitPrice' => self::PRICES['memoryPerGiBSecond'],
            'unit' => 'USD/GiB-second',
            'source' => $src,
            'verifiedAt' => '2026-09-30',
        ];

        if ($mult !== 1.0) {
            $perSecond *= $mult;
            $basis[] = [
                'item' => "region multiplier ({$region})",
                'unitPrice' => $mult,
                'unit' => 'x',
                'source' => "{$src} (\"Region selection 1.15 - 1.75x base prices\"; 1.15 for us/eu, otherwise the quoted upper bound)",
                'verifiedAt' => '2026-09-30',
            ];
        }

        $scaling = is_array($spec['scaling'] ?? null) ? $spec['scaling'] : [];
        $minInstances = is_numeric($scaling['minInstances'] ?? null) ? (int) $scaling['minInstances'] : 0;
        $monthly = $minInstances >= 1
            ? $perSecond * 86400 * 30
            : ($load['busyMsPerRequest'] / 1000.0) * $load['requestsPerDay'] * 30 * $perSecond;

        return [
            'currency' => 'USD',
            'monthly' => (float) number_format($monthly, 2, '.', ''),
            'basis' => $basis,
        ];
    }

    /**
     * @param  array<string,mixed>  $spec
     * @param  array<string,mixed>  $opts
     * @return array<string,mixed>
     */
    private function waitHealthy(array $spec, string $url, array $opts): array
    {
        $timeoutMs = is_numeric($opts['timeoutMs'] ?? null) ? (int) $opts['timeoutMs'] : self::DEFAULT_TIMEOUT_MS;
        $deadline = (microtime(true) * 1000.0) + $timeoutMs;
        $interval = max(1, $this->resolved()['pollIntervalMs']);
        $name = (string) ($spec['name'] ?? '');
        $healthPath = (string) ($spec['healthPath'] ?? '/health');
        $headers = ($spec['access'] ?? null) === 'private' ? $this->authHeaders($name) : [];

        while ((microtime(true) * 1000.0) < $deadline) {
            try {
                $remainingSec = max(0.001, min(10.0, ($deadline - (microtime(true) * 1000.0)) / 1000.0));
                $res = $this->http->request('GET', $url.$healthPath, [
                    'headers' => $headers,
                    'allow_redirects' => false,
                    'http_errors' => false,
                    'timeout' => $remainingSec,
                ]);
                $status = $res->getStatusCode();
                if ($status >= 200 && $status < 300) {
                    if (is_callable($opts['log'] ?? null)) {
                        ($opts['log'])("modal: {$name} healthy");
                    }

                    return $this->endpoint($spec, $url, 'ready');
                }
                if (is_callable($opts['log'] ?? null)) {
                    ($opts['log'])("modal: health {$status}, retrying");
                }
            } catch (Throwable) {
                if (is_callable($opts['log'] ?? null)) {
                    ($opts['log'])('modal: health probe failed, retrying');
                }
            }
            if ((microtime(true) * 1000.0) + $interval >= $deadline) {
                break;
            }
            usleep($interval * 1000);
        }

        return $this->endpoint($spec, $url, 'failed', 'health path not ready after '.round($timeoutMs / 1000).' s');
    }

    /**
     * @param  array<string,mixed>  $spec
     * @return array<string,mixed>
     */
    private function endpoint(array $spec, string $url, string $status, ?string $error = null): array
    {
        $out = [
            'id' => (string) ($spec['name'] ?? ''),
            'name' => (string) ($spec['name'] ?? ''),
            'provider' => $this->name,
            'url' => $url,
            'status' => $status,
            'region' => (string) ($spec['region'] ?? ''),
            'accelerator' => is_array($spec['accelerator'] ?? null) ? $spec['accelerator'] : ['kind' => 'cpu'],
            'scaling' => is_array($spec['scaling'] ?? null) ? $spec['scaling'] : [],
        ];
        if ($error !== null && $error !== '') {
            $out['error'] = $error;
        }

        return $out;
    }

    /** @return list<array<string,mixed>> */
    private function listApps(): array
    {
        $cfg = $this->resolved();
        $r = ($this->runner)($cfg['modalBin'], ['app', 'list', '--json'], ['env' => $this->commandEnv($cfg)]);
        if ($r['code'] !== 0) {
            $codeStr = $r['code'] === null ? 'null' : (string) $r['code'];
            throw new RuntimeException("model-hosting (modal): app list failed (exit {$codeStr})");
        }
        try {
            $parsed = json_decode($r['stdout'], true, 512, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new RuntimeException('model-hosting (modal): invalid app list');
        }
        if (! is_array($parsed) || ! array_is_list($parsed)) {
            return [];
        }
        $out = [];
        foreach ($parsed as $row) {
            if (is_array($row) && ! array_is_list($row)) {
                $out[] = $row;
            }
        }

        return $out;
    }

    /** @return array{tokenId:string,tokenSecret:string} */
    private function credentials(): array
    {
        $cfg = $this->resolved();
        if ($cfg['tokenId'] === null || $cfg['tokenSecret'] === null) {
            throw new ConfigurationError('MODAL_TOKEN_ID / MODAL_TOKEN_SECRET is not set — Modal model hosting is disabled.');
        }

        return ['tokenId' => $cfg['tokenId'], 'tokenSecret' => $cfg['tokenSecret']];
    }

    private function workspace(): string
    {
        $w = $this->resolved()['workspace'];
        if ($w === null) {
            throw new ConfigurationError('MODAL_WORKSPACE is not set — Modal model hosting is disabled.');
        }

        return $w;
    }

    /**
     * @param  array{tokenId:?string,tokenSecret:?string,environment:?string}  $cfg
     * @return array<string,string>
     */
    private function commandEnv(array $cfg): array
    {
        $env = [];
        if ($cfg['tokenId'] !== null) {
            $env['MODAL_TOKEN_ID'] = $cfg['tokenId'];
        }
        if ($cfg['tokenSecret'] !== null) {
            $env['MODAL_TOKEN_SECRET'] = $cfg['tokenSecret'];
        }
        if ($cfg['environment'] !== null) {
            $env['MODAL_ENVIRONMENT'] = $cfg['environment'];
        }

        return $env;
    }

    /**
     * @return array{tokenId:?string,tokenSecret:?string,workspace:?string,environment:?string,environmentSuffix:?string,proxyTokenId:?string,proxyTokenSecret:?string,addPython:?string,modalBin:string,pythonBin:string,startupTimeoutSeconds:int,pollIntervalMs:int}
     */
    private function resolved(): array
    {
        return [
            'tokenId' => $this->cfgOrEnv('tokenId', 'MODAL_TOKEN_ID'),
            'tokenSecret' => $this->cfgOrEnv('tokenSecret', 'MODAL_TOKEN_SECRET'),
            'workspace' => $this->cfgOrEnv('workspace', 'MODAL_WORKSPACE'),
            'environment' => $this->cfgOrEnv('environment', 'MODAL_ENVIRONMENT'),
            'environmentSuffix' => $this->cfgOrEnv('environmentSuffix', 'MODAL_ENVIRONMENT_SUFFIX'),
            'proxyTokenId' => $this->cfgOrEnv('proxyTokenId', 'MODAL_PROXY_TOKEN_ID'),
            'proxyTokenSecret' => $this->cfgOrEnv('proxyTokenSecret', 'MODAL_PROXY_TOKEN_SECRET'),
            'addPython' => is_string($this->config['addPython'] ?? null) && $this->config['addPython'] !== '' ? $this->config['addPython'] : null,
            'modalBin' => is_string($this->config['modalBin'] ?? null) && $this->config['modalBin'] !== '' ? $this->config['modalBin'] : 'modal',
            'pythonBin' => is_string($this->config['pythonBin'] ?? null) && $this->config['pythonBin'] !== '' ? $this->config['pythonBin'] : 'python3',
            'startupTimeoutSeconds' => is_numeric($this->config['startupTimeoutSeconds'] ?? null) ? (int) $this->config['startupTimeoutSeconds'] : 600,
            'pollIntervalMs' => is_numeric($this->config['pollIntervalMs'] ?? null) ? (int) $this->config['pollIntervalMs'] : 5000,
        ];
    }

    private function cfgOrEnv(string $cfgKey, string $envKey): ?string
    {
        if (is_string($this->config[$cfgKey] ?? null) && $this->config[$cfgKey] !== '') {
            return $this->config[$cfgKey];
        }
        $v = $_ENV[$envKey] ?? getenv($envKey);

        return is_string($v) && $v !== '' ? $v : null;
    }
}
