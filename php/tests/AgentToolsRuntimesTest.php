<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\AITools\InputNormalizer;
use Molecule\AITools\LineDiff;
use Molecule\AITools\LocalBackend;
use Molecule\AITools\SystemPrompt;
use Molecule\AITools\ToolCatalog;
use Molecule\AITools\ToolInputError;
use Molecule\AITools\Toolkit;
use Molecule\AITools\Utilities;
use Molecule\Bonds;
use Molecule\Core\CodeSandbox;
use Molecule\Providers\ClaudeCodeAgentRuntime;
use Molecule\Providers\PiAgentRuntime;
use Molecule\Providers\PiEvents;
use Molecule\Providers\PiModels;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class AgentToolsRuntimesTest extends TestCase
{
    /** @return array<string,mixed> */
    private static function reference(): array
    {
        static $ref;

        return $ref ??= json_decode(
            (new Process(['node', __DIR__.'/published/agent-tools-runtimes.mjs'], null, ['LOG_LEVEL' => 'silent']))->mustRun()->getOutput(),
            true,
            flags: JSON_THROW_ON_ERROR,
        );
    }

    public function test_ai_tools_contract(): void
    {
        $ref = self::reference()['aiTools'];
        $schema = [
            'name' => 'exec_command',
            'parameters' => [
                'type' => 'object',
                'properties' => [
                    'command' => ['type' => 'string'],
                    'cwd' => ['type' => 'string'],
                    'old_path' => ['type' => 'string'],
                    'path' => ['type' => 'string'],
                ],
                'required' => ['command'],
            ],
        ];
        self::assertSame($ref['norm1'], InputNormalizer::normalizeToolInput($schema, ['cmd' => 'echo hi', 'dir' => '/app', 'oldPath' => 'a.ts', 'timeout' => 10]));
        self::assertSame($ref['norm2'], InputNormalizer::normalizeToolInput($schema, ['command' => 42]));
        $norm3 = InputNormalizer::normalizeToolInput($schema, ['cwd' => '/tmp']);
        self::assertSame($ref['norm3'], $norm3);
        self::assertSame($ref['missingErr'], InputNormalizer::missingParamError($schema, $norm3['input'], $norm3['missing']));

        self::assertSame($ref['guardedMissing'], InputNormalizer::guardToolExecute($schema, static function (): never {
            throw new RuntimeException('boom');
        })(['cwd' => '/tmp']));
        self::assertSame($ref['guardedInputErr'], InputNormalizer::guardToolExecute($schema, static function (): never {
            throw new ToolInputError('Path escapes project root.');
        })(['command' => 'ls']));
        self::assertSame($ref['guardedSecretErr'], InputNormalizer::guardToolExecute($schema, static function (): never {
            throw new RuntimeException('DATABASE_URL=postgres://user:topsecret123@db/app');
        })(['command' => 'ls']));

        self::assertSame($ref['diffs'], [
            LineDiff::diffLineCount(['a', 'b', 'c'], ['a', 'x', 'c']),
            LineDiff::diffLineCount(['a', 'b'], ['a', 'b', 'c', 'd']),
            LineDiff::diffLineCount(['1', '2', '3'], ['3', '2', '1']),
            LineDiff::diffLineCount([], ['hello']),
        ]);

        self::assertSame($ref['redaction'], [
            'env' => Utilities::redactSecrets('DATABASE_URL=postgres://u:p@h/d'."\n".'author=luke'."\n".'AUTH_TOKEN=abc123456'."\n".'auth={authClient}'."\n".'{"password": "", "apiKey": "sk-live-999999", "jsonwebtoken": "9.0.2", "mode": "current-password"}'),
            'code' => Utilities::redactSecretsInCode("export SECRET_KEY=xyz123\nconst apiKeys = 'API keys'\nconst x = 1"),
            'masks' => [
                Utilities::addedRedactionMask("KEY='[REDACTED]'", 'KEY=abc'),
                Utilities::addedRedactionMask("KEY='[REDACTED]'", "KEY='[REDACTED]'"),
                Utilities::addedRedactionMask('prose [REDACTED] here', ''),
            ],
            'quoted' => Utilities::shellQuote("it's a \$test"),
            'stripped' => Utilities::stripControlChars("a\x00b\tc\nd\x1fe"),
        ]);

        $allTools = [
            ['name' => 'read_file', 'description' => 'Read a file. More details.', 'parameters' => ['type' => 'object'], 'execute' => static fn (): array => ['ok' => true]],
            ['name' => 'git_push', 'description' => "Push branch to remote.\nSecond line.", 'parameters' => ['type' => 'object'], 'execute' => static fn (): array => ['ok' => true]],
            ['name' => 'deploy_app', 'description' => 'Deploy application.', 'parameters' => ['type' => 'object'], 'execute' => static fn (): array => ['ok' => true]],
        ];
        $persisted = [];
        $catalog = new ToolCatalog(
            static fn (): array => $allTools,
            ['read_file'],
            [],
            static function (array $names) use (&$persisted): void {
                $persisted = $names;
            },
        );
        $loader = $catalog->loader();
        $actualCatalog = [
            'initialSelected' => array_map(static fn (array $t): string => $t['name'], $catalog->select()),
            'loaderDesc' => $loader['description'],
            'loadBad' => ($loader['execute'])(['names' => []]),
            'loadDenied' => ($loader['execute'])(['names' => ['unknown_tool']]),
            'loadOk' => ($loader['execute'])(['names' => ['git_push', 'git_push']]),
            'afterSelected' => array_map(static fn (array $t): string => $t['name'], $catalog->select()),
            'persisted' => $persisted,
        ];
        self::assertSame($ref['catalog'], $actualCatalog);

        self::assertSame($ref['prompt'], SystemPrompt::buildAgentPrompt([
            'agentName' => 'Synthase',
            'projectRoot' => '/workspace',
            'tools' => ['read_file', 'edit_file'],
            'projectDocs' => 'Follow strict types.',
            'discoveredSkills' => [['name' => 'auth', 'description' => 'Auth guide', 'path' => '.agents/skills/auth/SKILL.md']],
            'skills' => ['Inline reference'],
            'customSections' => ["## Extra\nDetails"],
        ]));

        // Exercise real LocalBackend + Toolkit guards, file ops, and command execution.
        $dir = sys_get_temp_dir().'/mol-ai-tools-'.bin2hex(random_bytes(6));
        mkdir($dir, 0777, true);
        try {
            $backend = new LocalBackend($dir);
            $tools = [];
            foreach (Toolkit::buildTools($backend) as $tool) {
                $tools[$tool['name']] = $tool;
            }
            $written = ($tools['write_file']['execute'])(['file' => 'src/app.txt', 'body' => "line1\nline2"]);
            self::assertTrue($written['ok']);
            self::assertSame(2, $written['linesAdded']);
            $edited = ($tools['edit_file']['execute'])(['path' => 'src/app.txt', 'old_string' => 'line2', 'new_string' => 'line2-updated']);
            self::assertTrue($edited['ok']);
            self::assertSame(1, $edited['linesAdded']);
            self::assertSame(1, $edited['linesRemoved']);
            $read = ($tools['read_file']['execute'])(['path' => 'src/app.txt']);
            self::assertSame("line1\nline2-updated", $read['content']);
            $escaped = ($tools['read_file']['execute'])(['path' => '../../etc/passwd']);
            self::assertStringContainsString('escapes project root', (string) ($escaped['error'] ?? ''));
            $cmd = ($tools['exec_command']['execute'])(['cmd' => 'printf "SECRET_KEY=topsecret\nhello"']);
            self::assertSame(0, $cmd['exitCode']);
            self::assertSame("SECRET_KEY=[REDACTED]\nhello", $cmd['stdout']);
        } finally {
            @unlink($dir.'/src/app.txt');
            @rmdir($dir.'/src');
            @rmdir($dir);
        }
    }

    public function test_claude_code_agent_runtime_contract(): void
    {
        $ref = self::reference()['claude'];
        self::assertSame($ref['hosts'], ClaudeCodeAgentRuntime::RUNTIME_ALLOWED_HOSTS);
        $ghToken = 'ghp_1234567890abcdefghij123456';

        $okSbx = $this->makeSandbox('ok');
        $bonds = new Bonds;
        (new CodeSandbox($bonds))->setProvider($okSbx['provider']);
        $claude = new ClaudeCodeAgentRuntime($bonds);
        $ok = $claude->run(
            ['repoUrl' => 'https://github.com/acme/widgets', 'instructions' => 'Fix bug', 'baseBranch' => 'main'],
            ['env' => ['ANTHROPIC_API_KEY' => 'sk-ant-secret-token-value', 'GITHUB_TOKEN' => $ghToken, 'UNUSED_SECRET' => 'must-not-pass']],
        );
        self::assertSame($ref['ok'], $this->normArtifact($ok));
        self::assertSame($ref['okDestroyed'], ($okSbx['destroyed'])());
        $agentCall = null;
        foreach (($okSbx['events'])() as $ev) {
            if ($ev['op'] === 'exec' && str_contains($ev['cmd'], 'claude -p')) {
                $agentCall = $ev;
            }
        }
        self::assertSame($ref['agentEnvKeys'], $agentCall['envKeys'] ?? null);

        self::assertSame($ref['badUrl'], $this->normArtifact($claude->run(['repoUrl' => 'http://evil.test/repo', 'instructions' => 'x'], ['env' => []])));
        self::assertSame($ref['badTok'], $this->normArtifact($claude->run(['repoUrl' => 'https://github.com/acme/widgets', 'instructions' => 'x'], ['env' => ['GITHUB_TOKEN' => 'bad']])));

        $noNetSbx = $this->makeSandbox('no-network');
        (new CodeSandbox($bonds))->setProvider($noNetSbx['provider']);
        self::assertSame($ref['noNet'], $this->normArtifact($claude->run(['repoUrl' => 'https://github.com/acme/widgets', 'instructions' => 'x'], ['env' => ['ANTHROPIC_API_KEY' => 'sk-ant-secret-token-value']])));
        self::assertSame($ref['noNetDestroyed'], ($noNetSbx['destroyed'])());

        $canarySbx = $this->makeSandbox('canary-open');
        (new CodeSandbox($bonds))->setProvider($canarySbx['provider']);
        self::assertSame($ref['canary'], $this->normArtifact($claude->run(['repoUrl' => 'https://github.com/acme/widgets', 'instructions' => 'x'], ['env' => ['ANTHROPIC_API_KEY' => 'sk-ant-secret-token-value']])));
        self::assertSame($ref['canaryDestroyed'], ($canarySbx['destroyed'])());
    }

    public function test_pi_agent_runtime_contract(): void
    {
        $ref = self::reference()['pi'];
        self::assertSame($ref['hosts'], PiAgentRuntime::RUNTIME_ALLOWED_HOSTS);
        self::assertSame($ref['providers'], PiModels::PI_PROVIDERS);
        self::assertSame($ref['modelMapCount'], count(PiModels::DEFAULT_MODEL_MAP));
        self::assertSame($ref['resolved'], [
            'mapped' => PiModels::resolvePiModel('deepseek-v4-pro'),
            'explicit' => PiModels::resolvePiModel('openrouter/qwen/qwen3-coder'),
        ]);
        $errors = [];
        foreach (['unmapped-model', 'unknownprov/foo'] as $bad) {
            try {
                PiModels::resolvePiModel($bad);
            } catch (RuntimeException $e) {
                $errors[] = $e->getMessage();
            }
        }
        self::assertSame($ref['errors'], $errors);

        $jsonl = $this->samplePiJsonl();
        self::assertSame($ref['recordCount'], count(PiEvents::splitJsonlRecords($jsonl)));
        self::assertSame($ref['summary'], PiEvents::summarizePiEvents($jsonl));

        $ghToken = 'ghp_1234567890abcdefghij123456';
        $okSbx = $this->makeSandbox('ok', $jsonl);
        $bonds = new Bonds;
        (new CodeSandbox($bonds))->setProvider($okSbx['provider']);
        $pi = new PiAgentRuntime($bonds, ['tools' => ['read', 'bash']]);
        $ok = $pi->run(
            ['repoUrl' => 'https://github.com/acme/widgets', 'instructions' => 'Fix bug', 'model' => 'deepseek-v4-pro'],
            ['env' => ['DEEPSEEK_API_KEY' => 'ds-secret-key-999999', 'GITHUB_TOKEN' => $ghToken]],
        );
        self::assertSame($ref['ok'], $this->normArtifact($ok));
        self::assertSame($ref['okDestroyed'], ($okSbx['destroyed'])());
        $agentCall = null;
        foreach (($okSbx['events'])() as $ev) {
            if ($ev['op'] === 'exec' && str_contains($ev['cmd'], 'pi --mode json')) {
                $agentCall = $ev;
            }
        }
        self::assertSame($ref['agentEnvKeys'], $agentCall['envKeys'] ?? null);
        self::assertSame($ref['missingKey'], $this->normArtifact($pi->run(
            ['repoUrl' => 'https://github.com/acme/widgets', 'instructions' => 'Fix bug', 'model' => 'deepseek-v4-pro'],
            ['env' => []],
        )));
    }

    /**
     * @param  array<string,mixed>  $artifact
     * @return array<string,mixed>
     */
    private function normArtifact(array $artifact): array
    {
        return [
            'exitStatus' => $artifact['exitStatus'],
            'patch' => $artifact['patch'],
            'logs' => $artifact['logs'],
            'usage' => $artifact['usage'] ?? null,
            'sandboxId' => $artifact['sandboxId'] ?? null,
        ];
    }

    private function samplePiJsonl(): string
    {
        return implode("\r\n", [
            json_encode(['type' => 'session', 'version' => 3], JSON_THROW_ON_ERROR),
            'not-json-noise',
            json_encode(['type' => 'tool_execution_start', 'toolName' => 'bash', 'args' => ['command' => 'npm test']], JSON_THROW_ON_ERROR),
            json_encode(['type' => 'tool_execution_end', 'toolName' => 'bash', 'isError' => true], JSON_THROW_ON_ERROR),
            json_encode(['type' => 'auto_retry_start', 'attempt' => 1, 'maxAttempts' => 3, 'errorMessage' => '429'], JSON_THROW_ON_ERROR),
            json_encode(['type' => 'auto_retry_end', 'success' => true], JSON_THROW_ON_ERROR),
            json_encode(['type' => 'compaction_end', 'reason' => 'limit', 'result' => ['usage' => ['input' => 10, 'output' => 5, 'cacheRead' => 2, 'cacheWrite' => 1]]], JSON_THROW_ON_ERROR),
            json_encode([
                'type' => 'message_end',
                'message' => [
                    'role' => 'assistant',
                    'provider' => 'deepseek',
                    'model' => 'deepseek-v4-pro',
                    'stopReason' => 'stop',
                    'usage' => ['input' => 100, 'output' => 40, 'cacheRead' => 20, 'cacheWrite' => 5],
                    'content' => [['type' => 'text', 'text' => "Line 1\u{2028}kept"], ['type' => 'text', 'text' => 'Done.']],
                ],
            ], JSON_THROW_ON_ERROR),
            json_encode(['type' => 'agent_settled'], JSON_THROW_ON_ERROR),
        ])."\n";
    }

    /** @return array{provider:object,events:\Closure():list<array<string,mixed>>,destroyed:\Closure():?string} */
    private function makeSandbox(string $mode, string $piJsonl = ''): array
    {
        $events = [];
        $destroyed = null;
        $record = static function (array $ev) use (&$events): void {
            $events[] = $ev;
        };
        $execFn = static function (string $cmd, array $opts = []) use ($record, $mode, $piJsonl): array {
            $envKeys = is_array($opts['env'] ?? null) ? array_keys($opts['env']) : [];
            sort($envKeys);
            $record(['op' => 'exec', 'cmd' => $cmd, 'envKeys' => $envKeys]);
            if (str_contains($cmd, "fetch('https://example.com/')")) {
                return ['stdout' => '', 'stderr' => '', 'exitCode' => $mode === 'canary-open' ? 0 : 1];
            }
            if (str_contains($cmd, "fetch('https://")) {
                return ['stdout' => '', 'stderr' => '', 'exitCode' => 0];
            }
            if (str_contains($cmd, 'claude -p')) {
                return [
                    'stdout' => json_encode([
                        'is_error' => false,
                        'result' => 'Fixed using sk-ant-secret-token-value',
                        'modelUsage' => ['claude-sonnet-5-5' => ['inputTokens' => 120, 'outputTokens' => 30, 'cacheReadInputTokens' => 10, 'cacheCreationInputTokens' => 5]],
                    ], JSON_THROW_ON_ERROR),
                    'stderr' => '',
                    'exitCode' => 0,
                ];
            }
            if (str_contains($cmd, 'pi --mode json')) {
                return ['stdout' => $piJsonl, 'stderr' => '', 'exitCode' => 0];
            }
            if (str_contains($cmd, 'git diff --cached')) {
                return ['stdout' => " 1 file changed\ndiff --git a/a.txt b/a.txt\n+ok", 'stderr' => '', 'exitCode' => 0];
            }

            return ['stdout' => '', 'stderr' => '', 'exitCode' => 0];
        };
        $handle = $mode === 'no-network'
            ? new class($record, $execFn)
            {
                public string $id = 'sbx-123';

                /**
                 * @param  \Closure(array<string,mixed>):void  $record
                 * @param  \Closure(string,array<string,mixed>):array{stdout:string,stderr:string,exitCode:int}  $execFn
                 */
                public function __construct(private \Closure $record, private \Closure $execFn) {}

                public function writeFile(string $path, string $content): void
                {
                    ($this->record)(['op' => 'writeFile', 'path' => $path, 'content' => $content]);
                }

                /**
                 * @param  array<string,mixed>  $opts
                 * @return array{stdout:string,stderr:string,exitCode:int}
                 */
                public function exec(string $cmd, array $opts = []): array
                {
                    return ($this->execFn)($cmd, $opts);
                }
            }
        : new class($record, $execFn)
        {
            public string $id = 'sbx-123';

            /**
             * @param  \Closure(array<string,mixed>):void  $record
             * @param  \Closure(string,array<string,mixed>):array{stdout:string,stderr:string,exitCode:int}  $execFn
             */
            public function __construct(private \Closure $record, private \Closure $execFn) {}

            /** @param list<string> $hosts */
            public function applyNetwork(array $hosts): void
            {
                ($this->record)(['op' => 'applyNetwork', 'hosts' => $hosts]);
            }

            public function writeFile(string $path, string $content): void
            {
                ($this->record)(['op' => 'writeFile', 'path' => $path, 'content' => $content]);
            }

            /**
             * @param  array<string,mixed>  $opts
             * @return array{stdout:string,stderr:string,exitCode:int}
             */
            public function exec(string $cmd, array $opts = []): array
            {
                return ($this->execFn)($cmd, $opts);
            }
        };
        $provider = new class($handle, $record, $destroyed)
        {
            private ?string $destroyedRef;

            /** @param \Closure(array<string,mixed>):void $record */
            public function __construct(private object $handle, private \Closure $record, ?string &$destroyed)
            {
                $this->destroyedRef = &$destroyed;
            }

            /** @param array<string,mixed> $cfg */
            public function create(array $cfg): object
            {
                ($this->record)(['op' => 'create', 'labels' => $cfg['labels'] ?? [], 'env' => $cfg['env'] ?? []]);

                return $this->handle;
            }

            public function destroy(string $id): void
            {
                $this->destroyedRef = $id;
            }
        };

        return [
            'provider' => $provider,
            'events' => static function () use (&$events): array {
                return $events;
            },
            'destroyed' => static function () use (&$destroyed): ?string {
                return $destroyed;
            },
        ];
    }
}
