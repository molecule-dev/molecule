<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\AITools\Utilities;
use Molecule\Bonds;
use Molecule\Core\CodeSandbox;
use RuntimeException;
use Throwable;

final class PiAgentRuntime
{
    /** @var list<string> */
    public const array RUNTIME_ALLOWED_HOSTS = [
        'github.com',
        'api.github.com',
        'codeload.github.com',
        'objects.githubusercontent.com',
        'registry.npmjs.org',
    ];

    public const string DEFAULT_PI_CLI_PACKAGE = '@earendil-works/pi-coding-agent@1.0.0';

    private const string REPO_DIR = '/workspace/repo';

    private const string PROMPT_PATH = '/workspace/prompt.md';

    private const string EGRESS_CANARY_HOST = 'example.com';

    private const string GITHUB_REPO_URL_RE = '/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(\.git)?$/';

    private const string GITHUB_TOKEN_RE = '/^(ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}$/';

    private const string PROBE_HOST_RE = '/^[a-z0-9.-]+$/i';

    public readonly string $name;

    private readonly int $timeoutMs;

    private readonly string $cliPackage;

    private readonly string $defaultModel;

    private readonly int $setupSlackMs;

    private readonly bool $approveProjectFiles;

    /** @var list<string>|null */
    private readonly ?array $tools;

    /** @var array<string,string> */
    private readonly array $modelMap;

    /** @var array<string,array{keyEnv:string,host:string}> */
    private readonly array $providers;

    /** @param array<string,mixed> $config */
    public function __construct(private readonly Bonds $bonds, array $config = [])
    {
        $this->name = 'pi';
        $this->timeoutMs = (int) ($config['timeoutMs'] ?? 600000);
        $this->cliPackage = (string) ($config['cliPackage'] ?? self::DEFAULT_PI_CLI_PACKAGE);
        $this->defaultModel = (string) ($config['defaultModel'] ?? 'claude-sonnet-5-5');
        $this->setupSlackMs = (int) ($config['setupSlackMs'] ?? 240000);
        $this->approveProjectFiles = (bool) ($config['approveProjectFiles'] ?? false);
        $this->tools = is_array($config['tools'] ?? null) ? array_values($config['tools']) : null;
        $this->modelMap = array_replace(PiModels::DEFAULT_MODEL_MAP, is_array($config['modelMap'] ?? null) ? $config['modelMap'] : []);
        $this->providers = array_replace(PiModels::PI_PROVIDERS, is_array($config['providers'] ?? null) ? $config['providers'] : []);
    }

    /**
     * @param  array<string,mixed>  $spec
     * @param  array<string,mixed>  $opts
     * @return array<string,mixed>
     */
    public function run(array $spec, array $opts): array
    {
        $provider = (new CodeSandbox($this->bonds))->requireProvider();
        $totalBudgetMs = (int) ($spec['timeoutMs'] ?? $this->timeoutMs);
        $sandboxBudgetMs = $totalBudgetMs + $this->setupSlackMs;
        $started = (int) round(microtime(true) * 1000);
        $logs = [];
        $env = is_array($opts['env'] ?? null) ? $opts['env'] : [];
        $onLog = $opts['onLog'] ?? null;
        $isAborted = static function () use ($opts): bool {
            $signal = $opts['signal'] ?? null;
            if (is_callable($signal)) {
                return (bool) $signal();
            }

            return is_array($signal) && ! empty($signal['aborted']);
        };
        $abortCheck = static function () use ($isAborted): void {
            if ($isAborted()) {
                throw new RuntimeException('__MOL_AGENT_CANCELLED__');
            }
        };
        $log = static function (string $line) use (&$logs, $onLog): void {
            $logs[] = $line;
            if (is_callable($onLog)) {
                try {
                    $onLog($line);
                } catch (Throwable) {
                }
            }
        };

        $sandboxId = null;
        try {
            $abortCheck();
            $repoUrl = (string) ($spec['repoUrl'] ?? '');
            if (preg_match(self::GITHUB_REPO_URL_RE, $repoUrl) !== 1) {
                throw new RuntimeException('repoUrl must be an https GitHub repo URL (https://github.com/owner/repo), got: '.json_encode(substr($repoUrl, 0, 100), JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES));
            }
            $githubToken = (string) ($env['GITHUB_TOKEN'] ?? '');
            if ($githubToken !== '' && preg_match(self::GITHUB_TOKEN_RE, $githubToken) !== 1) {
                throw new RuntimeException('GITHUB_TOKEN does not look like a GitHub token (expected ghp_/gho_/ghu_/ghs_/github_pat_ followed by at least 20 more characters) — refusing the run rather than placing a malformed credential into the sandbox.');
            }
            $resolved = PiModels::resolvePiModel((string) (! empty($spec['model']) ? $spec['model'] : $this->defaultModel), $this->modelMap, $this->providers);
            $modelKey = (string) ($env[$resolved['access']['keyEnv']] ?? '');
            if ($modelKey === '') {
                throw new RuntimeException("{$resolved['access']['keyEnv']} is missing from opts.env — Pi needs it to call {$resolved['provider']} ({$resolved['qualified']}).");
            }
            $allowOut = array_values(array_unique([$resolved['access']['host'], ...self::RUNTIME_ALLOWED_HOSTS, ...($spec['allowedHosts'] ?? [])]));
            self::assertProbeSafeHosts($allowOut);

            $handle = self::invoke($provider, 'create', [
                'projectId' => 'agent-run-'.base_convert((string) $started, 10, 36),
                'env' => [],
                'labels' => ['molecule.agent-run' => '1'],
            ]);
            if (! is_object($handle)) {
                throw new RuntimeException('sandbox provider did not return a sandbox handle');
            }
            $sandboxId = (string) (get_object_vars($handle)['id'] ?? '');

            if (! method_exists($handle, 'applyNetwork')) {
                throw new RuntimeException('sandbox provider cannot enforce per-run egress; refusing agent run');
            }
            self::invoke($handle, 'applyNetwork', $allowOut);
            self::assertEgress($handle, $allowOut);
            $abortCheck();

            $askpass = $githubToken !== '' ? self::buildAskpassHelper($githubToken) : null;
            $gitEnvPrefix = $askpass !== null ? 'GIT_ASKPASS='.Utilities::shellQuote($askpass['path']).' GIT_TERMINAL_PROMPT=0 ' : '';
            if ($askpass !== null) {
                $staged = self::execHandle($handle, $askpass['stageCommand'], ['timeout' => 5000]);
                if (($staged['exitCode'] ?? 1) !== 0) {
                    throw new RuntimeException('failed to stage the git credential helper inside the sandbox');
                }
            }
            try {
                $clone = self::execHandle($handle, $gitEnvPrefix.'git clone --depth 1 '.Utilities::shellQuote($repoUrl).' '.self::REPO_DIR, ['timeout' => min(180000, $sandboxBudgetMs)]);
                if (($clone['exitCode'] ?? 1) !== 0) {
                    throw new RuntimeException('clone failed: '.substr(self::redact((string) (($clone['stderr'] ?? '') ?: ($clone['stdout'] ?? '')), $env), 0, 300));
                }
                if (! empty($spec['baseBranch'])) {
                    $branch = (string) $spec['baseBranch'];
                    $co = self::execHandle($handle, 'cd '.self::REPO_DIR.' && '.$gitEnvPrefix.'git fetch --depth 1 origin '.Utilities::shellQuote($branch).' && git checkout '.Utilities::shellQuote($branch), ['timeout' => 120000]);
                    if (($co['exitCode'] ?? 1) !== 0) {
                        throw new RuntimeException('checkout '.$branch.' failed: '.substr(self::redact((string) ($co['stderr'] ?? ''), $env), 0, 200));
                    }
                }
            } finally {
                if ($askpass !== null) {
                    try {
                        self::execHandle($handle, $askpass['cleanupCommand'], ['timeout' => 5000]);
                    } catch (Throwable) {
                    }
                }
            }
            $abortCheck();

            $nodeCheck = self::execHandle($handle, "node -e \"const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)\"", ['timeout' => 15000]);
            if (($nodeCheck['exitCode'] ?? 1) !== 0) {
                throw new RuntimeException('pi CLI needs Node.js >= 22.19 in the sandbox image.');
            }
            $install = self::execHandle($handle, 'npm install -g --ignore-scripts '.Utilities::shellQuote($this->cliPackage), ['timeout' => min(300000, $sandboxBudgetMs)]);
            if (($install['exitCode'] ?? 1) !== 0) {
                throw new RuntimeException('pi CLI install failed: '.substr(Utilities::redactSecrets((string) ($install['stderr'] ?? '')), 0, 300));
            }
            $abortCheck();

            self::invoke($handle, 'writeFile', self::PROMPT_PATH, (string) ($spec['instructions'] ?? ''));
            $elapsed = (int) round(microtime(true) * 1000) - $started;
            $deadlineMs = max(30000, $totalBudgetMs - $elapsed);
            $agentStarted = (int) round(microtime(true) * 1000);
            $agent = self::execHandle(
                $handle,
                'cd '.self::REPO_DIR.' && cat '.self::PROMPT_PATH.' | '.$this->piCommand($resolved),
                [
                    'env' => [
                        'PI_OFFLINE' => '1',
                        'PI_SKIP_VERSION_CHECK' => '1',
                        'PI_TELEMETRY' => '0',
                        $resolved['access']['keyEnv'] => $modelKey,
                    ],
                    'timeout' => $deadlineMs,
                ],
            );
            $abortCheck();

            $events = PiEvents::summarizePiEvents((string) ($agent['stdout'] ?? ''));
            foreach ($events['lines'] as $line) {
                $log(self::redact($line, $env));
            }
            if ($events['lastText'] !== '') {
                $log(self::redact(substr($events['lastText'], -4000), $env));
            }
            if ($events['unparsed'] > 0) {
                $log("[agent-run] {$events['unparsed']} non-JSON stdout record(s) ignored");
            }
            if (! $events['sawSessionHeader']) {
                $log('[agent-run] pi wrote no session header: '.substr(self::redact((string) ($agent['stderr'] ?? ''), $env), -1000));
            }

            $exitStatus = 'completed';
            if (! $events['settled']) {
                $ranOut = ((int) round(microtime(true) * 1000) - $agentStarted) >= ($deadlineMs - 1000);
                $exitStatus = $ranOut ? 'timeout' : 'failed';
                $log('[agent-run] pi ended before agent_settled (exit '.($agent['exitCode'] ?? 1).')');
            } elseif (($events['lastStopReason'] ?? null) === 'aborted') {
                $exitStatus = 'cancelled';
            } elseif (
                ($events['lastStopReason'] ?? null) === 'error'
                || ! array_key_exists('lastStopReason', $events)
                || array_key_exists('retryFailure', $events)
                || ($agent['exitCode'] ?? 1) !== 0
            ) {
                $exitStatus = 'failed';
            }
            $expectedWho = $resolved['provider'].'/'.preg_replace('/:(off|minimal|low|medium|high|xhigh|max)$/', '', $resolved['model']);
            $wrongModel = array_values(array_filter($events['answeredBy'], static fn (string $who): bool => $who !== $expectedWho));
            if ($wrongModel !== []) {
                $exitStatus = 'failed';
                $log('[agent-run] pi answered with '.implode(', ', $wrongModel).', not the requested '.$resolved['qualified']);
            }

            $stage = self::execHandle($handle, 'cd '.self::REPO_DIR.' && git add -A && (git diff --cached --stat && git diff --cached)', ['timeout' => 60000]);
            $patch = self::extractPatch((string) ($stage['stdout'] ?? ''));
            $out = [
                'exitStatus' => $exitStatus,
                'patch' => $patch,
                'logs' => self::redact(implode("\n", $logs), $env),
                'sandboxId' => $sandboxId,
                'computeMs' => (int) round(microtime(true) * 1000) - $started,
            ];
            if (isset($events['usage'])) {
                $out['usage'] = $events['usage'];
            }

            return $out;
        } catch (Throwable $error) {
            $cancelled = $error->getMessage() === '__MOL_AGENT_CANCELLED__';
            $timedOut = ! $cancelled && preg_match('/timed? ?out|timeout|ETIMEDOUT/i', $error->getMessage()) === 1;
            $label = $cancelled ? 'cancelled by caller' : ($timedOut ? 'task budget exhausted' : 'run failed');
            $msg = $cancelled ? 'cancelled' : $error->getMessage();
            $out = [
                'exitStatus' => $cancelled ? 'cancelled' : ($timedOut ? 'timeout' : 'failed'),
                'patch' => '',
                'logs' => self::redact(implode("\n", $logs)."\n[agent-run] {$label}: {$msg}", $env),
                'computeMs' => (int) round(microtime(true) * 1000) - $started,
            ];
            if ($sandboxId !== null) {
                $out['sandboxId'] = $sandboxId;
            }

            return $out;
        } finally {
            if ($sandboxId !== null) {
                try {
                    self::invoke($provider, 'destroy', $sandboxId);
                } catch (Throwable) {
                }
            }
        }
    }

    private static function invoke(object $target, string $method, mixed ...$args): mixed
    {
        $call = [$target, $method];
        if (! is_callable($call)) {
            throw new RuntimeException("Sandbox target does not implement {$method}");
        }

        return $call(...$args);
    }

    /**
     * @param  array<string,mixed>  $opts
     * @return array<string,mixed>
     */
    private static function execHandle(object $handle, string $cmd, array $opts = []): array
    {
        $res = self::invoke($handle, 'exec', $cmd, $opts);

        return is_array($res) ? $res : ['stdout' => '', 'stderr' => '', 'exitCode' => 1];
    }

    /** @param array{qualified:string} $resolved */
    private function piCommand(array $resolved): string
    {
        $parts = [
            'pi',
            '--mode json',
            '--no-session',
            '--offline',
            $this->approveProjectFiles ? '--approve' : '--no-approve',
            '--model '.Utilities::shellQuote($resolved['qualified']),
        ];
        if ($this->tools !== null && $this->tools !== []) {
            $parts[] = '--tools '.Utilities::shellQuote(implode(',', $this->tools));
        }

        return implode(' ', $parts);
    }

    /** @param list<string> $allowedHosts */
    private static function assertEgress(object $handle, array $allowedHosts): void
    {
        $probe = static function (string $host) use ($handle): bool {
            $r = self::execHandle(
                $handle,
                "node -e \"fetch('https://{$host}/').then(r => process.exit(0)).catch(() => process.exit(1))\" --input-type=module 2>/dev/null",
                ['timeout' => 15000],
            );

            return ($r['exitCode'] ?? 1) === 0;
        };
        $canaryReached = $probe(self::EGRESS_CANARY_HOST);
        foreach ($allowedHosts as $host) {
            if (! $probe($host)) {
                throw new RuntimeException("Egress pre-flight failed: {$host} is on the run's allowlist but was not reachable — refusing to inject credentials into a sandbox whose network is not what the run assumed.");
            }
        }
        if ($canaryReached) {
            throw new RuntimeException('Egress pre-flight failed: '.self::EGRESS_CANARY_HOST.' is NOT on the run\'s allowlist but was reachable — egress is not deny-by-default. Refusing to inject credentials.');
        }
    }

    /** @param list<string> $hosts */
    private static function assertProbeSafeHosts(array $hosts): void
    {
        foreach ($hosts as $host) {
            if (preg_match(self::PROBE_HOST_RE, $host) !== 1 || str_contains($host, '..')) {
                throw new RuntimeException('allowedHosts entry '.json_encode(substr($host, 0, 100), JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES).' is not a bare hostname — refusing the run before it can reach the egress probe.');
            }
        }
    }

    /** @return array{path:string,stageCommand:string,cleanupCommand:string} */
    private static function buildAskpassHelper(string $token): array
    {
        $path = '/tmp/.mol-git-askpass-'.bin2hex(random_bytes(16));
        $script = implode("\n", [
            '#!/bin/sh',
            'case "$1" in',
            '  Username*) printf %s '.Utilities::shellQuote('x-access-token').' ;;',
            '  *) printf %s '.Utilities::shellQuote($token).' ;;',
            'esac',
            '',
        ]);
        $b64 = base64_encode($script);

        return [
            'path' => $path,
            'stageCommand' => "printf %s '{$b64}' | base64 -d > {$path} && chmod 700 {$path}",
            'cleanupCommand' => "rm -f {$path}",
        ];
    }

    /** @param array<string,mixed> $env */
    private static function redact(string $text, array $env): string
    {
        $out = $text;
        foreach ($env as $value) {
            if (is_string($value) && strlen($value) >= 8) {
                $out = str_replace($value, '[REDACTED]', $out);
            }
        }

        return Utilities::redactSecrets($out);
    }

    private static function extractPatch(string $stdout): string
    {
        $at = strpos($stdout, 'diff --git ');

        return $at === false ? '' : rtrim(substr($stdout, $at), "\n")."\n";
    }
}
