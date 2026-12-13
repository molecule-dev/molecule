<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\AITools\Utilities;
use Molecule\Bonds;
use Molecule\Core\CodeSandbox;
use RuntimeException;
use Throwable;

final class ClaudeCodeAgentRuntime
{
    /** @var list<string> */
    public const array RUNTIME_ALLOWED_HOSTS = [
        'api.anthropic.com',
        'github.com',
        'api.github.com',
        'codeload.github.com',
        'objects.githubusercontent.com',
        'registry.npmjs.org',
    ];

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

    /** @param array<string,mixed> $config */
    public function __construct(private readonly Bonds $bonds, array $config = [])
    {
        $this->name = 'claude-code';
        $this->timeoutMs = (int) ($config['timeoutMs'] ?? 600000);
        $this->cliPackage = (string) ($config['cliPackage'] ?? '@anthropic-ai/claude-code@2.1.289');
        $this->defaultModel = (string) ($config['defaultModel'] ?? 'claude-sonnet-5-5');
        $this->setupSlackMs = (int) ($config['setupSlackMs'] ?? 240000);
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

        $allowOut = array_values(array_unique([...self::RUNTIME_ALLOWED_HOSTS, ...($spec['allowedHosts'] ?? [])]));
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

            $install = self::execHandle($handle, 'npm install -g '.Utilities::shellQuote($this->cliPackage), ['timeout' => min(300000, $sandboxBudgetMs)]);
            if (($install['exitCode'] ?? 1) !== 0) {
                throw new RuntimeException('claude CLI install failed: '.substr(Utilities::redactSecrets((string) ($install['stderr'] ?? '')), 0, 300));
            }
            $abortCheck();

            self::invoke($handle, 'writeFile', self::PROMPT_PATH, (string) ($spec['instructions'] ?? ''));
            $elapsed = (int) round(microtime(true) * 1000) - $started;
            $deadlineMs = max(30000, $totalBudgetMs - $elapsed);
            $model = (string) (! empty($spec['model']) ? $spec['model'] : $this->defaultModel);
            $modelFlag = $model !== '' ? '--model '.Utilities::shellQuote($model) : '';
            $agentEnv = [
                'ANTHROPIC_API_KEY' => (string) ($env['ANTHROPIC_API_KEY'] ?? ''),
                'GITHUB_TOKEN' => $githubToken,
            ];
            if (! empty($env['ANTHROPIC_BASE_URL'])) {
                $agentEnv['ANTHROPIC_BASE_URL'] = (string) $env['ANTHROPIC_BASE_URL'];
            }
            if (! empty($env['ANTHROPIC_AUTH_TOKEN'])) {
                $agentEnv['ANTHROPIC_AUTH_TOKEN'] = (string) $env['ANTHROPIC_AUTH_TOKEN'];
            }
            $agent = self::execHandle(
                $handle,
                'cd '.self::REPO_DIR.' && cat '.self::PROMPT_PATH.' | claude -p --output-format json '.$modelFlag.' --dangerously-skip-permissions',
                ['env' => $agentEnv, 'timeout' => $deadlineMs],
            );
            $abortCheck();

            $stdout = (string) ($agent['stdout'] ?? '');
            $cli = self::parseClaudeJson($stdout);
            $resultText = is_string($cli['result'] ?? null) ? $cli['result'] : $stdout;
            $log(self::redact(substr($resultText, -4000), $env));

            $stage = self::execHandle($handle, 'cd '.self::REPO_DIR.' && git add -A && (git diff --cached --stat && git diff --cached)', ['timeout' => 60000]);
            $patch = self::extractPatch((string) ($stage['stdout'] ?? ''));
            $out = [
                'exitStatus' => (! empty($cli['is_error']) || ($agent['exitCode'] ?? 1) !== 0) ? 'failed' : 'completed',
                'patch' => $patch,
                'logs' => self::redact(implode("\n", $logs), $env),
                'sandboxId' => $sandboxId,
                'computeMs' => (int) round(microtime(true) * 1000) - $started,
            ];
            $usage = self::firstUsage($cli);
            if ($usage !== null) {
                $out['usage'] = $usage;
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

    /** @return array<string,mixed> */
    private static function parseClaudeJson(string $stdout): array
    {
        $start = strpos($stdout, '{');
        if ($start === false) {
            return [];
        }
        $decoded = json_decode(substr($stdout, $start), true);

        return is_array($decoded) ? $decoded : [];
    }

    /**
     * @param  array<string,mixed>  $cli
     * @return array<string,mixed>|null
     */
    private static function firstUsage(array $cli): ?array
    {
        if (is_array($cli['modelUsage'] ?? null)) {
            foreach ($cli['modelUsage'] as $entry) {
                if (is_array($entry) && (($entry['inputTokens'] ?? 0) + ($entry['outputTokens'] ?? 0)) > 0) {
                    $out = [
                        'inputTokens' => (int) ($entry['inputTokens'] ?? 0),
                        'outputTokens' => (int) ($entry['outputTokens'] ?? 0),
                    ];
                    if (array_key_exists('cacheReadInputTokens', $entry)) {
                        $out['cacheReadTokens'] = $entry['cacheReadInputTokens'];
                    }
                    if (array_key_exists('cacheCreationInputTokens', $entry)) {
                        $out['cacheCreationTokens'] = $entry['cacheCreationInputTokens'];
                    }

                    return $out;
                }
            }
        }
        $u = $cli['usage'] ?? null;
        if (is_array($u) && (($u['input_tokens'] ?? 0) + ($u['output_tokens'] ?? 0)) > 0) {
            $out = [
                'inputTokens' => (int) ($u['input_tokens'] ?? 0),
                'outputTokens' => (int) ($u['output_tokens'] ?? 0),
            ];
            if (array_key_exists('cache_read_input_tokens', $u)) {
                $out['cacheReadTokens'] = $u['cache_read_input_tokens'];
            }
            if (array_key_exists('cache_creation_input_tokens', $u)) {
                $out['cacheCreationTokens'] = $u['cache_creation_input_tokens'];
            }

            return $out;
        }

        return null;
    }

    private static function extractPatch(string $stdout): string
    {
        $at = strpos($stdout, 'diff --git ');

        return $at === false ? '' : rtrim(substr($stdout, $at), "\n")."\n";
    }
}
