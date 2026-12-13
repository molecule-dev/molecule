<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Closure;
use RuntimeException;
use Throwable;

/**
 * Polyrepo Git workspace discovery, checkpointing, bundling, restoration, and
 * reconstruction verification using an injected `GitExec` callback.
 *
 * @phpstan-type GitExecResult array{stdout:string,stderr:string,exitCode:int}
 * @phpstan-type GitExec callable(list<string>,array{cwd?:string}):GitExecResult
 * @phpstan-type GitRemote array{name:string,url:string}
 * @phpstan-type DiscoveredRepo array{path:string,headSha:?string,branch:?string,remotes:list<GitRemote>,bare:bool,dirty:bool,headOnRemoteTrackingRef:bool,remotesContainingHead:list<string>}
 * @phpstan-type UnreadableRepo array{path:string,reason:string}
 * @phpstan-type RepoDiscovery array{repos:list<DiscoveredRepo>,unreadable:list<UnreadableRepo>}
 * @phpstan-type ArchivedRepo array{repoPath:string,bundlePath:string}
 * @phpstan-type ReconstructionMismatch array{kind:string,path:string,detail:string}
 * @phpstan-type ReconstructionReport array{ok:bool,mismatches:list<ReconstructionMismatch>,checkedRepos:int}
 */
final class GitWorkspace
{
    public const string FALLBACK_AUTHOR_NAME = 'molecule.dev archiver';

    public const string FALLBACK_AUTHOR_EMAIL = 'archiver@molecule.dev';

    private const string NO_HOOKS_PATH = '/dev/null/molecule-archiver-no-hooks';

    private const string SHELL_ALIAS = 'molecule-archiver-shell';

    private const string UNBORN_PLACEHOLDER_BRANCH = 'refs/heads/molecule-restore-unborn';

    private const int DEFAULT_MAX_DEPTH = 6;

    private const int SKIPPED_PROBE_DEPTH = 2;

    private const int MAX_REPORTED_FILES = 25;

    /** @var list<string> */
    public const array DEFAULT_SKIP_DIRS = [
        'node_modules',
        '.git',
        '.pnpm-store',
        '.yarn',
        'bower_components',
        '__pycache__',
    ];

    /** @var array<string,string> */
    public const array UNREADABLE_REASONS = [
        'gitRefused' => 'git-refused',
        'skippedDirectory' => 'skipped-directory',
        'depthLimit' => 'depth-limit',
        'unreadableDirectory' => 'unreadable-directory',
        'symlinkedDirectory' => 'symlinked-directory',
    ];

    /** @var array<string,string> */
    public const array RECONSTRUCTION_MISMATCH_KINDS = [
        'unarchivedRepo' => 'unarchived-repo',
        'unverifiableRepo' => 'unverifiable-repo',
        'bundleUnrestorable' => 'bundle-unrestorable',
        'headMismatch' => 'head-mismatch',
        'refMismatch' => 'ref-mismatch',
        'contentMismatch' => 'content-mismatch',
        'unattestableContent' => 'unattestable-content',
        'uncommittedWork' => 'uncommitted-work',
        'enumerationIncomplete' => 'enumeration-incomplete',
    ];

    /** @var list<string> */
    public const array HERMETIC_CONFIG = [
        '-c',
        'status.showUntrackedFiles=all',
        '-c',
        'core.excludesFile=/dev/null',
        '-c',
        'core.attributesFile=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath='.self::NO_HOOKS_PATH,
        '-c',
        'core.quotePath=false',
        '-c',
        'core.precomposeUnicode=false',
        '-c',
        'core.ignorecase=false',
        '-c',
        'diff.noprefix=false',
        '-c',
        'diff.ignoreSubmodules=none',
    ];

    /** @var list<array{entry:string,operation:string,howToFinish:string}> */
    private const array IN_PROGRESS_STATES = [
        ['entry' => 'MERGE_HEAD', 'operation' => 'merge', 'howToFinish' => 'git merge --continue / git merge --abort'],
        ['entry' => 'REBASE_HEAD', 'operation' => 'rebase', 'howToFinish' => 'git rebase --continue / git rebase --abort'],
        ['entry' => 'rebase-merge', 'operation' => 'interactive or merge-based rebase', 'howToFinish' => 'git rebase --continue / git rebase --abort'],
        ['entry' => 'rebase-apply', 'operation' => 'rebase or patch application (git am)', 'howToFinish' => 'git rebase --abort, or git am --abort'],
        ['entry' => 'CHERRY_PICK_HEAD', 'operation' => 'cherry-pick', 'howToFinish' => 'git cherry-pick --continue / git cherry-pick --abort'],
        ['entry' => 'BISECT_LOG', 'operation' => 'bisect', 'howToFinish' => 'git bisect reset'],
    ];

    /** @var list<string> */
    private const array BARE_MARKERS = ['HEAD', 'objects'];

    /** @var list<string> */
    private const array GIT_OWNED_SUBDIRECTORIES = ['modules', 'worktrees'];

    /** @param (callable(list<string>,array{cwd?:string}):GitExecResult)|null $exec */
    public function __construct(private readonly mixed $exec = null) {}

    /**
     * Build a default local `git` executor using `proc_open` with an argv array (no shell).
     *
     * @return Closure(list<string>,array{cwd?:string}):GitExecResult
     */
    public static function localExec(): Closure
    {
        return static function (array $args, array $options = []): array {
            $cwd = $options['cwd'] ?? sys_get_temp_dir();
            $cmd = ['git', ...array_values($args)];
            $spec = [
                0 => ['pipe', 'r'],
                1 => ['pipe', 'w'],
                2 => ['pipe', 'w'],
            ];
            $env = $_ENV;
            foreach (getenv() as $k => $v) {
                $env[$k] = $v;
            }
            $env['GIT_TERMINAL_PROMPT'] = '0';

            $proc = @proc_open($cmd, $spec, $pipes, $cwd, $env);
            if (! is_resource($proc)) {
                throw new RuntimeException('Failed to spawn git process');
            }
            fclose($pipes[0]);
            $stdout = stream_get_contents($pipes[1]);
            $stderr = stream_get_contents($pipes[2]);
            fclose($pipes[1]);
            fclose($pipes[2]);
            $exitCode = proc_close($proc);

            return [
                'stdout' => is_string($stdout) ? $stdout : '',
                'stderr' => is_string($stderr) ? $stderr : '',
                'exitCode' => $exitCode,
            ];
        };
    }

    /**
     * @param  GitExec  $exec
     * @param  array{skipDirs?:list<string>,maxDepth?:int}  $options
     * @return RepoDiscovery
     */
    public static function discoverRepos(callable $exec, string $workspaceRoot, array $options = []): array
    {
        if (! is_dir($workspaceRoot) || ! is_readable($workspaceRoot)) {
            throw new RuntimeException(
                "cannot discover repos: workspaceRoot {$workspaceRoot} is not a readable directory. "
                .'Refusing to report an empty workspace, which a caller would read as "there is nothing here to archive".',
            );
        }

        $skipList = $options['skipDirs'] ?? self::DEFAULT_SKIP_DIRS;
        $skipDirs = array_fill_keys($skipList, true);
        $maxDepth = $options['maxDepth'] ?? self::DEFAULT_MAX_DEPTH;

        /** @var list<DiscoveredRepo> $repos */
        $repos = [];
        /** @var list<UnreadableRepo> $unreadable */
        $unreadable = [];
        $seeds = [['dir' => $workspaceRoot, 'depth' => 0, 'nominate' => true]];

        while ($seeds !== []) {
            $walk = self::findRepoDirs($exec, $workspaceRoot, $skipDirs, $maxDepth, $seeds);
            $reSeed = [];
            array_push($unreadable, ...$walk['unreadable']);

            foreach ($walk['repoDirs'] as $candidate) {
                try {
                    $described = self::describeRepo($exec, $workspaceRoot, $candidate['dir'], $candidate['bareCandidate']);
                    if ($described === null) {
                        $reSeed[] = ['dir' => $candidate['dir'], 'depth' => $candidate['depth'], 'nominate' => false];

                        continue;
                    }
                    $repos[] = $described;
                } catch (Throwable $error) {
                    $unreadable[] = [
                        'path' => self::toWorkspacePath($workspaceRoot, $candidate['dir']) ?? '.',
                        'reason' => self::UNREADABLE_REASONS['gitRefused'].': '.$error->getMessage(),
                    ];
                    if ($candidate['bareCandidate']) {
                        $reSeed[] = ['dir' => $candidate['dir'], 'depth' => $candidate['depth'], 'nominate' => false];
                    }
                }
            }

            $seeds = $reSeed;
        }

        usort($repos, self::byWorkspacePath(...));
        usort($unreadable, self::byWorkspacePath(...));

        return ['repos' => $repos, 'unreadable' => $unreadable];
    }

    /**
     * @param  GitExec  $exec
     */
    public static function checkpointRepo(callable $exec, string $repoPath, string $message): ?string
    {
        if (trim($message) === '') {
            throw new RuntimeException(
                "cannot checkpoint {$repoPath}: a non-empty commit message is required (git rejects an empty message)",
            );
        }

        $observed = self::readRepoLayout($exec, $repoPath);
        if (isset($observed['error'])) {
            throw new RuntimeException("cannot checkpoint {$repoPath}: git rev-parse failed ({$observed['error']})");
        }
        $layout = $observed['layout'];

        if ($layout['bare']) {
            throw new RuntimeException(
                "cannot checkpoint {$repoPath}: it is a BARE repository (no working tree), so there is "
                .'nothing to stage and nothing to commit. Do not skip it — a bare repo still holds refs '
                .'and objects that exist nowhere else; bundle it directly with bundleRepo.',
            );
        }

        self::assertNoOperationInProgress($exec, $repoPath);

        $reading = self::readStatus($exec, $repoPath, $layout['workTree']);
        if (isset($reading['failure'])) {
            $failure = $reading['failure'];
            if ($failure['retried'] === null) {
                throw self::gitError([...$layout['workTree'], 'status', '--porcelain'], $failure['original'], $repoPath);
            }
            throw self::filterError($repoPath, 'reading the working tree status', $failure['drivers'], $failure['original'], $failure['retried']);
        }

        if ($reading['status']['entries'] === []) {
            return null;
        }

        $drivers = self::configuredFilterDrivers($exec, $repoPath);
        $overrides = self::filterOverrides($drivers);

        $addArgs = [...$layout['workTree'], 'add', '-A'];
        $added = self::runGitAllowFail($exec, [...$overrides, ...$addArgs], $repoPath);
        if ($added['exitCode'] !== 0) {
            throw self::gitError([...$overrides, ...$addArgs], $added, $repoPath);
        }

        $staged = self::runGitAllowFail($exec, [...$overrides, ...$layout['workTree'], 'diff', '--cached', '--quiet'], $repoPath);
        if ($staged['exitCode'] === 0) {
            return null;
        }
        if ($staged['exitCode'] > 1) {
            throw self::gitError(['diff', '--cached', '--quiet'], $staged, $repoPath);
        }

        $name = self::readConfig($exec, $repoPath, 'user.name');
        $email = self::readConfig($exec, $repoPath, 'user.email');
        $identity = [];
        if ($name === '') {
            $identity[] = '-c';
            $identity[] = 'user.name='.self::FALLBACK_AUTHOR_NAME;
        }
        if ($email === '') {
            $identity[] = '-c';
            $identity[] = 'user.email='.self::FALLBACK_AUTHOR_EMAIL;
        }

        $commitArgs = [
            ...$overrides,
            ...$identity,
            ...$layout['workTree'],
            '-c',
            'core.hooksPath='.self::NO_HOOKS_PATH,
            'commit',
            '--no-verify',
            '--no-gpg-sign',
            '-m',
            $message,
        ];
        $committed = self::runGitAllowFail($exec, $commitArgs, $repoPath);
        if ($committed['exitCode'] !== 0) {
            throw self::gitError($commitArgs, $committed, $repoPath);
        }

        $head = self::runGit($exec, ['rev-parse', '--verify', 'HEAD'], $repoPath);

        return trim($head['stdout']);
    }

    /**
     * @param  GitExec  $exec
     */
    public static function bundleRepo(callable $exec, string $repoPath, string $bundlePath): void
    {
        $head = self::runGitAllowFail($exec, ['rev-parse', '--verify', 'HEAD'], $repoPath);
        if ($head['exitCode'] !== 0) {
            $refs = self::runGit($exec, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/'], $repoPath);
            if (trim($refs['stdout']) === '') {
                $isBare = self::runGitAllowFail($exec, ['rev-parse', '--is-bare-repository'], $repoPath);
                if ($isBare['exitCode'] === 0 && trim($isBare['stdout']) === 'true') {
                    throw new RuntimeException(
                        "cannot bundle {$repoPath}: it is an EMPTY BARE repository (no refs at all) — a mirror "
                        .'created with git init --bare that nothing has been pushed to yet. It holds no objects '
                        .'and no refs, so there is genuinely nothing to archive: SKIP it. (checkpointRepo cannot '
                        .'help here — a bare repo has no working tree to commit.)',
                    );
                }

                throw new RuntimeException(
                    "cannot bundle {$repoPath}: the repository has no commits (no refs and an unborn HEAD), "
                    .'and git refuses to create an empty bundle. Checkpoint the working tree first '
                    .'(checkpointRepo) or skip this repo — there is nothing to archive.',
                );
            }
        }

        self::runGit($exec, ['bundle', 'create', '--', $bundlePath, '--all'], $repoPath);
    }

    /**
     * @param  GitExec  $exec
     * @param  array{workspaceRoot?:string}  $options
     */
    public static function headOnRemote(callable $exec, string $repoPath, string $remote, array $options = []): bool
    {
        try {
            $head = self::runGitAllowFail($exec, ['rev-parse', '--verify', 'HEAD'], $repoPath);
            if ($head['exitCode'] !== 0) {
                return false;
            }
            $headSha = trim($head['stdout']);
            if ($headSha === '') {
                return false;
            }

            if (isset($options['workspaceRoot'])) {
                $expanded = self::runGitAllowFail($exec, ['ls-remote', '--get-url', '--', $remote], $repoPath);
                if ($expanded['exitCode'] !== 0) {
                    return false;
                }
                $location = self::classifyRemoteUrl($expanded['stdout']);
                if ($location['kind'] === 'undecidable') {
                    return false;
                }
                if ($location['kind'] === 'local') {
                    $containment = self::isInsideResolved($exec, $options['workspaceRoot'], self::resolvePath($repoPath, $location['path']));
                    if ($containment !== 'outside') {
                        return false;
                    }
                }
            }

            $listed = self::runGitAllowFail($exec, ['ls-remote', '--heads', '--tags', '--', $remote], $repoPath);
            if ($listed['exitCode'] !== 0) {
                return false;
            }

            foreach (explode("\n", $listed['stdout']) as $line) {
                $tab = strpos($line, "\t");
                if ($tab !== false && $tab > 0 && trim(substr($line, 0, $tab)) === $headSha) {
                    return true;
                }
            }

            return false;
        } catch (Throwable) {
            return false;
        }
    }

    /**
     * @param  GitExec  $exec
     * @param  array{headBranch?:string,detachedHead?:bool}  $options
     */
    public static function restoreRepo(callable $exec, string $bundlePath, string $destination, array $options = []): void
    {
        $detachedHead = ($options['detachedHead'] ?? false) === true;
        $hasHeadBranch = array_key_exists('headBranch', $options);

        if ($detachedHead && $hasHeadBranch) {
            throw new RuntimeException(
                "cannot restore {$bundlePath} into {$destination}: options.headBranch and "
                .'options.detachedHead describe different HEAD states, so only one may be given. A source '
                .'repo is either on a branch (DiscoveredRepo.branch) or detached (branch === null).',
            );
        }

        $requestedRef = $hasHeadBranch ? self::toBranchRef((string) $options['headBranch']) : null;
        self::assertEmptyDestination($destination);

        self::runGit($exec, ['init', '--quiet', '--', $destination]);
        self::runGit(
            $exec,
            ['fetch', '--update-head-ok', '--force', '--quiet', '--', $bundlePath, '+refs/*:refs/*'],
            $destination,
        );

        $bundleRefs = self::parseBundleRefs(
            self::runGit($exec, ['bundle', 'list-heads', '--', $bundlePath], $destination)['stdout'],
        );
        if ($bundleRefs === []) {
            throw new RuntimeException(
                "cannot restore {$bundlePath} into {$destination}: the bundle lists NO refs. git bundle "
                .'create never writes an empty bundle, so this file is truncated or corrupt — it carries '
                .'none of the repository\'s commits. Re-create it from the source repo; do NOT treat this '
                .'as a successful restore.',
            );
        }

        $bundleHead = null;
        foreach ($bundleRefs as $ref) {
            if ($ref['name'] === 'HEAD') {
                $bundleHead = $ref;
                break;
            }
        }

        if ($detachedHead) {
            if ($bundleHead === null) {
                throw new RuntimeException(
                    "cannot restore {$bundlePath} into {$destination}: options.detachedHead was asked for, but "
                    ."the bundle carries no HEAD — the source's HEAD was UNBORN, which is a different state "
                    .'again. Every ref HAS been restored; pass the unborn branch as headBranch, or omit both.',
                );
            }
            self::runGit($exec, ['update-ref', '--no-deref', 'HEAD', $bundleHead['sha']], $destination);
            self::resetHard($exec, $destination);

            return;
        }

        if ($requestedRef !== null) {
            $exists = self::runGitAllowFail($exec, ['rev-parse', '--verify', '--quiet', $requestedRef], $destination);
            if ($exists['exitCode'] === 0) {
                self::runGit($exec, ['symbolic-ref', 'HEAD', $requestedRef], $destination);
                self::resetHard($exec, $destination);

                return;
            }
            if ($bundleHead === null) {
                self::runGit($exec, ['symbolic-ref', 'HEAD', $requestedRef], $destination);

                return;
            }
            throw new RuntimeException(
                "cannot restore {$bundlePath} into {$destination}: options.headBranch asked for "
                ."{$requestedRef}, but the bundle carries no such ref. Every ref in the bundle HAS been "
                .'restored — nothing was lost — but HEAD was not moved. Pass the branch recorded for THIS '
                .'repo (DiscoveredRepo.branch), or omit it to fall back to the best-effort guess.',
            );
        }

        if ($bundleHead === null) {
            $born = self::runGitAllowFail($exec, ['rev-parse', '--verify', '--quiet', 'HEAD'], $destination);
            if ($born['exitCode'] === 0) {
                $taken = [];
                foreach ($bundleRefs as $r) {
                    $taken[$r['name']] = true;
                }
                $placeholder = self::UNBORN_PLACEHOLDER_BRANCH;
                for ($suffix = 2; isset($taken[$placeholder]); $suffix++) {
                    $placeholder = self::UNBORN_PLACEHOLDER_BRANCH."-{$suffix}";
                }
                self::runGit($exec, ['symbolic-ref', 'HEAD', $placeholder], $destination);
            }

            return;
        }

        $headBranch = null;
        foreach ($bundleRefs as $ref) {
            if (str_starts_with($ref['name'], 'refs/heads/') && $ref['sha'] === $bundleHead['sha']) {
                $headBranch = $ref;
                break;
            }
        }

        if ($headBranch === null) {
            self::runGit($exec, ['update-ref', '--no-deref', 'HEAD', $bundleHead['sha']], $destination);
        } else {
            self::runGit($exec, ['symbolic-ref', 'HEAD', $headBranch['name']], $destination);
        }
        self::resetHard($exec, $destination);
    }

    /**
     * @param  GitExec  $exec
     */
    public static function verifyBundle(callable $exec, string $bundlePath, string $scratchGitDir): bool
    {
        self::runGitAllowFail($exec, ['init', '--bare', '--quiet', '--', $scratchGitDir]);
        $result = self::runGitAllowFail($exec, ["--git-dir={$scratchGitDir}", 'bundle', 'verify', '--', $bundlePath]);

        return $result['exitCode'] === 0;
    }

    /**
     * @param  GitExec  $exec
     */
    public static function verifyBundleRestorable(callable $exec, string $bundlePath, string $scratchDir): bool
    {
        try {
            self::restoreRepo($exec, $bundlePath, $scratchDir);

            return true;
        } catch (Throwable) {
            return false;
        }
    }

    /**
     * @param  GitExec  $exec
     * @param  list<ArchivedRepo>  $restored
     * @return ReconstructionReport
     */
    public static function verifyWorkspaceReconstruction(
        callable $exec,
        string $workspaceRoot,
        array $restored,
        string $scratchDir,
    ): array {
        self::assertDirectory($exec, $workspaceRoot, 'workspaceRoot');
        self::assertDirectory($exec, $scratchDir, 'scratchDir');

        /** @var list<ReconstructionMismatch> $mismatches */
        $mismatches = [];
        /** @var array<string,string> $archivedBareRepos */
        $archivedBareRepos = [];
        /** @var array<string,true> $archivedPaths */
        $archivedPaths = [];
        foreach ($restored as $entry) {
            $archivedPaths[$entry['repoPath']] = true;
        }
        $checkedRepos = 0;

        foreach ($restored as $archived) {
            $repoPath = $archived['repoPath'];
            $bundlePath = $archived['bundlePath'];
            $liveDir = $repoPath === '.' ? $workspaceRoot : self::joinPath($workspaceRoot, $repoPath);
            $live = self::readRepoFacts($exec, $liveDir, true);

            if (isset($live['error'])) {
                $mismatches[] = [
                    'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['unverifiableRepo'],
                    'path' => $repoPath,
                    'detail' => "the live repository at {$liveDir} could not be inspected ({$live['error']}), so its bundle {$bundlePath} could not be compared against anything",
                ];

                continue;
            }
            $liveFacts = $live['facts'];
            if ($liveFacts['bare']) {
                $archivedBareRepos[$repoPath] = $liveFacts['gitDir'];
            }

            $destSeg = $repoPath === '.' ? '%2E' : rawurlencode($repoPath);
            $destination = self::joinPath($scratchDir, $destSeg);

            try {
                $restoreOpts = [];
                if ($liveFacts['head'] === 'detached') {
                    if ($liveFacts['headSha'] !== null) {
                        $restoreOpts['detachedHead'] = true;
                    }
                } else {
                    $restoreOpts['headBranch'] = substr($liveFacts['head'], strlen('branch:'));
                }
                self::restoreRepo($exec, $bundlePath, $destination, $restoreOpts);
            } catch (Throwable $e) {
                $mismatches[] = [
                    'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['bundleUnrestorable'],
                    'path' => $repoPath,
                    'detail' => "{$bundlePath} did not restore into {$destination}: ".$e->getMessage(),
                ];

                continue;
            }

            $copy = self::readRepoFacts($exec, $destination, false);
            if (isset($copy['error'])) {
                $mismatches[] = [
                    'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['bundleUnrestorable'],
                    'path' => $repoPath,
                    'detail' => "the repository restored from {$bundlePath} could not be inspected ({$copy['error']})",
                ];

                continue;
            }
            $copyFacts = $copy['facts'];
            $checkedRepos++;

            if ($liveFacts['headSha'] !== $copyFacts['headSha']) {
                $liveDisp = $liveFacts['headSha'] ?? '(unborn)';
                $copyDisp = $copyFacts['headSha'] ?? '(unborn)';
                $mismatches[] = [
                    'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['headMismatch'],
                    'path' => $repoPath,
                    'detail' => "HEAD is {$liveDisp} in the workspace but {$copyDisp} in the archive",
                ];
            }

            if ($liveFacts['head'] !== $copyFacts['head']) {
                $mismatches[] = [
                    'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['headMismatch'],
                    'path' => $repoPath,
                    'detail' => "HEAD is '{$liveFacts['head']}' in the workspace but '{$copyFacts['head']}' in the archive — the commits match, but a restore would put the user on a different branch",
                ];
            }

            $liveRefs = self::toRefMap($liveFacts['refs']);
            $copyRefs = self::toRefMap($copyFacts['refs']);
            foreach ($liveRefs as $name => $sha) {
                if (! array_key_exists($name, $copyRefs)) {
                    $mismatches[] = [
                        'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['refMismatch'],
                        'path' => $repoPath,
                        'detail' => "{$name} ({$sha}) exists in the workspace but NOT in the archive",
                    ];
                } elseif ($copyRefs[$name] !== $sha) {
                    $mismatches[] = [
                        'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['refMismatch'],
                        'path' => $repoPath,
                        'detail' => "{$name} is {$sha} in the workspace but {$copyRefs[$name]} in the archive",
                    ];
                }
            }
            foreach ($copyRefs as $name => $sha) {
                if (! array_key_exists($name, $liveRefs)) {
                    $mismatches[] = [
                        'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['refMismatch'],
                        'path' => $repoPath,
                        'detail' => "{$name} ({$sha}) exists in the archive but NOT in the workspace",
                    ];
                }
            }

            $inRepo = static fn (string $p): string => $repoPath === '.' ? $p : "{$repoPath}/{$p}";

            if ($liveFacts['files'] !== null && $copyFacts['files'] !== null) {
                $liveFiles = self::toFileMap($liveFacts['files']);
                $copyFiles = self::toFileMap($copyFacts['files']);
                $differing = [];

                foreach ($liveFiles as $path => $entry) {
                    if (! array_key_exists($path, $copyFiles)) {
                        $differing[] = ['path' => $path, 'detail' => "tracked in the workspace ({$entry}) but NOT in the archive"];
                    } elseif ($copyFiles[$path] !== $entry) {
                        $differing[] = ['path' => $path, 'detail' => "is '{$entry}' in the workspace but '{$copyFiles[$path]}' in the archive (mode, content, or stage differs)"];
                    }
                }
                foreach ($copyFiles as $path => $entry) {
                    if (! array_key_exists($path, $liveFiles)) {
                        $differing[] = ['path' => $path, 'detail' => "in the archive ({$entry}) but NOT tracked in the workspace"];
                    }
                }
                foreach ($liveFacts['lostModes'] as $path) {
                    $differing[] = [
                        'path' => $path,
                        'detail' => 'is EXECUTABLE in the workspace but the index records a non-executable mode, and this repository ignores mode changes (core.fileMode=false), so the bit is in no bundle and the restored file would not be executable',
                    ];
                }

                foreach (array_slice($differing, 0, self::MAX_REPORTED_FILES) as $diff) {
                    $mismatches[] = [
                        'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['contentMismatch'],
                        'path' => $inRepo($diff['path']),
                        'detail' => $diff['detail'],
                    ];
                }
                if (count($differing) > self::MAX_REPORTED_FILES) {
                    $extra = count($differing) - self::MAX_REPORTED_FILES;
                    $total = count($differing);
                    $mismatches[] = [
                        'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['contentMismatch'],
                        'path' => $repoPath,
                        'detail' => "…and {$extra} further tracked file(s) differ ({$total} in total)",
                    ];
                }
            }

            foreach (array_slice($liveFacts['unattestable'], 0, self::MAX_REPORTED_FILES) as $path) {
                $mismatches[] = [
                    'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['unattestableContent'],
                    'path' => $inRepo($path),
                    'detail' => 'this tracked file carries a skip-worktree or assume-unchanged index bit, so git reports its INDEX entry and never looks at the file on disk: neither git status nor ls-files can show what it actually contains, and the archive holds only the committed version. Clear the bit (git update-index --no-skip-worktree --no-assume-unchanged -- <path>) and archive again, or confirm the working-tree copy is expendable.',
                ];
            }
            if (count($liveFacts['unattestable']) > self::MAX_REPORTED_FILES) {
                $extra = count($liveFacts['unattestable']) - self::MAX_REPORTED_FILES;
                $total = count($liveFacts['unattestable']);
                $mismatches[] = [
                    'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['unattestableContent'],
                    'path' => $repoPath,
                    'detail' => "…and {$extra} further file(s) carry a skip-worktree or assume-unchanged bit ({$total} in total)",
                ];
            }

            if ($liveFacts['detachedWorkTree'] !== null) {
                $workTreePath = self::toWorkspacePath(
                    $workspaceRoot,
                    self::resolvePath($liveFacts['gitDir'], $liveFacts['detachedWorkTree']),
                );
                if ($workTreePath === null || ! isset($archivedPaths[$workTreePath])) {
                    $mismatches[] = [
                        'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['unattestableContent'],
                        'path' => $repoPath,
                        'detail' => "this repository IS its own git dir, but it configures a working tree elsewhere (core.worktree={$liveFacts['detachedWorkTree']}) — that tree was not inspected here, no bundle carries its uncommitted state, and no archived repository covers it",
                    ];
                }
            }

            if ($liveFacts['status'] !== null && $liveFacts['status'] !== []) {
                $count = count($liveFacts['status']);
                $sample = implode('; ', array_slice($liveFacts['status'], 0, self::MAX_REPORTED_FILES));
                $mismatches[] = [
                    'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['uncommittedWork'],
                    'path' => $repoPath,
                    'detail' => "the live repository has {$count} uncommitted or untracked change(s) that no bundle carries ({$sample}) — checkpointRepo did not run, or did not finish",
                ];
            }
        }

        $enumeration = self::enumerateRepos($exec, $workspaceRoot);
        if ($enumeration['incomplete'] !== null) {
            $mismatches[] = [
                'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['enumerationIncomplete'],
                'path' => '.',
                'detail' => "the independent enumeration of {$workspaceRoot} did not complete ({$enumeration['incomplete']}), so it cannot be said that every repository was archived",
            ];
        }

        foreach (array_keys($archivedPaths) as $repoPath) {
            if (! isset($enumeration['repoPaths'][$repoPath])) {
                $mismatches[] = [
                    'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['enumerationIncomplete'],
                    'path' => $repoPath,
                    'detail' => 'the independent enumeration did not find this archived repository, so it is not finding repositories at all — its report that nothing else is unarchived cannot be trusted',
                ];
            }
        }

        $enumeratedSorted = array_keys($enumeration['repoPaths']);
        sort($enumeratedSorted);
        foreach ($enumeratedSorted as $repoPath) {
            if (isset($archivedPaths[$repoPath])) {
                continue;
            }
            if (self::belongsToArchivedBareRepo($exec, $workspaceRoot, $repoPath, $archivedBareRepos)) {
                continue;
            }
            $absDir = $repoPath === '.' ? $workspaceRoot : self::joinPath($workspaceRoot, $repoPath);
            if (self::isProvablyEmptyRepo($exec, $absDir)) {
                continue;
            }
            $mismatches[] = [
                'kind' => self::RECONSTRUCTION_MISMATCH_KINDS['unarchivedRepo'],
                'path' => $repoPath,
                'detail' => "a repository at this path was found by the gate's own filesystem enumeration but NO bundle covers it. Releasing the workspace would delete it — archive it, or prove it holds nothing",
            ];
        }

        return [
            'ok' => $mismatches === [],
            'mismatches' => $mismatches,
            'checkedRepos' => $checkedRepos,
        ];
    }

    // --- Instance delegates ---

    /**
     * @param  array{skipDirs?:list<string>,maxDepth?:int}  $options
     * @return RepoDiscovery
     */
    public function discover(string $workspaceRoot, array $options = []): array
    {
        return self::discoverRepos($this->resolveExec(), $workspaceRoot, $options);
    }

    public function checkpoint(string $repoPath, string $message): ?string
    {
        return self::checkpointRepo($this->resolveExec(), $repoPath, $message);
    }

    public function bundle(string $repoPath, string $bundlePath): void
    {
        self::bundleRepo($this->resolveExec(), $repoPath, $bundlePath);
    }

    /** @param array{headBranch?:string,detachedHead?:bool} $options */
    public function restore(string $bundlePath, string $destination, array $options = []): void
    {
        self::restoreRepo($this->resolveExec(), $bundlePath, $destination, $options);
    }

    /** @return GitExec */
    private function resolveExec(): callable
    {
        return is_callable($this->exec) ? $this->exec : self::localExec();
    }

    // --- Internal helpers ---

    /**
     * @param  list<string>  $args
     * @return list<string>
     */
    private static function pinConfig(array $args): array
    {
        return array_merge(self::HERMETIC_CONFIG, $args);
    }

    /**
     * @param  list<string>  $args
     * @return list<string>
     */
    private static function unpinConfig(array $args): array
    {
        $n = count(self::HERMETIC_CONFIG);
        if (count($args) >= $n && array_slice($args, 0, $n) === self::HERMETIC_CONFIG) {
            return array_slice($args, $n);
        }

        return $args;
    }

    /**
     * @param  list<string>  $args
     * @param  GitExecResult  $result
     */
    private static function gitError(array $args, array $result, ?string $cwd = null): RuntimeException
    {
        $rendered = 'git '.implode(' ', array_map(
            static fn (string $a): string => preg_match('/\s/', $a) === 1 ? json_encode($a, JSON_THROW_ON_ERROR) : $a,
            self::unpinConfig($args),
        ));
        $where = $cwd !== null && $cwd !== '' ? " in {$cwd}" : '';
        $raw = trim($result['stderr']) !== '' ? trim($result['stderr']) : (trim($result['stdout']) !== '' ? trim($result['stdout']) : '(no output)');
        $lines = array_values(array_filter(array_map('trim', explode("\n", $raw)), static fn (string $l): bool => $l !== ''));
        $detail = $lines !== [] ? implode(' ', $lines) : '(no output)';

        return new RuntimeException("{$rendered} failed{$where} (exit {$result['exitCode']}): {$detail}");
    }

    /**
     * @param  GitExec  $exec
     * @param  list<string>  $args
     * @return GitExecResult
     */
    private static function runGit(callable $exec, array $args, ?string $cwd = null): array
    {
        $result = $exec(self::pinConfig($args), $cwd === null ? [] : ['cwd' => $cwd]);
        if ($result['exitCode'] !== 0) {
            throw self::gitError($args, $result, $cwd);
        }

        return $result;
    }

    /**
     * @param  GitExec  $exec
     * @param  list<string>  $args
     * @return GitExecResult
     */
    private static function runGitAllowFail(callable $exec, array $args, ?string $cwd = null): array
    {
        return $exec(self::pinConfig($args), $cwd === null ? [] : ['cwd' => $cwd]);
    }

    /**
     * @param  GitExec  $exec
     * @param  list<string>  $args
     * @return GitExecResult
     */
    private static function runProgram(callable $exec, string $program, array $args): array
    {
        return $exec(self::pinConfig(['-c', 'alias.'.self::SHELL_ALIAS."=!{$program}", self::SHELL_ALIAS, ...$args]), []);
    }

    /** @param GitExec $exec */
    private static function realPath(callable $exec, string $path): ?string
    {
        foreach ([
            ['readlink', ['-f', '--', $path]],
            ['realpath', ['--', $path]],
        ] as [$prog, $args]) {
            $res = self::runProgram($exec, $prog, $args);
            $resolved = preg_replace('/\r?\n$/', '', $res['stdout']) ?? $res['stdout'];
            if ($res['exitCode'] === 0 && $resolved !== '') {
                return $resolved;
            }
        }

        return null;
    }

    /**
     * @param  GitExec  $exec
     * @return list<string>
     */
    private static function configuredFilterDrivers(callable $exec, string $repoPath): array
    {
        $result = self::runGitAllowFail(
            $exec,
            ['config', '--name-only', '--get-regexp', '^filter\..*\.(clean|smudge|process|required)$'],
            $repoPath,
        );
        if ($result['exitCode'] !== 0) {
            return [];
        }
        $drivers = [];
        foreach (explode("\n", $result['stdout']) as $line) {
            $key = trim($line);
            $lastDot = strrpos($key, '.');
            if (str_starts_with($key, 'filter.') && $lastDot !== false && $lastDot > strlen('filter.')) {
                $drivers[substr($key, strlen('filter.'), $lastDot - strlen('filter.'))] = true;
            }
        }

        return array_keys($drivers);
    }

    /**
     * @param  list<string>  $drivers
     * @return list<string>
     */
    private static function filterOverrides(array $drivers): array
    {
        $out = [];
        foreach ($drivers as $driver) {
            $out[] = '-c';
            $out[] = "filter.{$driver}.process=";
            $out[] = '-c';
            $out[] = "filter.{$driver}.clean=";
            $out[] = '-c';
            $out[] = "filter.{$driver}.smudge=";
            $out[] = '-c';
            $out[] = "filter.{$driver}.required=false";
        }

        return $out;
    }

    /**
     * @param  GitExec  $exec
     * @return array{layout:array{gitDir:string,bare:bool,workTree:list<string>,detachedWorkTree:?string}}|array{error:string}
     */
    private static function readRepoLayout(callable $exec, string $repoDir): array
    {
        $result = self::runGitAllowFail($exec, ['rev-parse', '--absolute-git-dir', '--git-dir'], $repoDir);
        if ($result['exitCode'] !== 0) {
            $raw = trim($result['stderr']) !== '' ? trim($result['stderr']) : (trim($result['stdout']) !== '' ? trim($result['stdout']) : '(no output)');

            return ['error' => implode(' ', explode("\n", $raw))];
        }
        $lines = array_map('trim', explode("\n", $result['stdout']));
        $absoluteGitDir = $lines[0];
        $gitDirSpelling = $lines[1] ?? '';
        if ($absoluteGitDir === '') {
            return ['error' => "git rev-parse --absolute-git-dir printed nothing for {$repoDir}"];
        }

        $canonicalRepoDir = self::realPath($exec, $repoDir);
        $bare = $canonicalRepoDir === null ? $gitDirSpelling === '.' : $absoluteGitDir === $canonicalRepoDir;
        $detachedWorkTree = null;
        if ($bare) {
            $cfg = self::runGitAllowFail($exec, ['config', '--get', 'core.worktree'], $repoDir);
            if ($cfg['exitCode'] === 0 && trim($cfg['stdout']) !== '') {
                $detachedWorkTree = trim($cfg['stdout']);
            }
        }

        return [
            'layout' => [
                'gitDir' => $absoluteGitDir,
                'bare' => $bare,
                'workTree' => $bare ? [] : ['-c', 'core.bare=false', "--work-tree={$repoDir}"],
                'detachedWorkTree' => $detachedWorkTree,
            ],
        ];
    }

    /** @return list<string> */
    private static function parsePorcelainZ(string $stdout): array
    {
        $records = explode("\0", $stdout);
        $entries = [];
        $count = count($records);
        for ($i = 0; $i < $count; $i++) {
            $record = $records[$i];
            if ($record === '') {
                continue;
            }
            $change = substr($record, 0, 2);
            if ((str_starts_with($change, 'R') || str_starts_with($change, 'C')) && $i + 1 < $count) {
                $entries[] = $record.' <- '.$records[$i + 1];
                $i++;

                continue;
            }
            $entries[] = $record;
        }

        return $entries;
    }

    /**
     * @param  GitExec  $exec
     * @param  list<string>  $workTree
     * @return array{status:array{entries:list<string>,overrides:list<string>,drivers:list<string>}}|array{failure:array{args:list<string>,original:GitExecResult,retried:?GitExecResult,drivers:list<string>}}
     */
    private static function readStatus(callable $exec, string $repoDir, array $workTree): array
    {
        $drivers = self::configuredFilterDrivers($exec, $repoDir);
        $overrides = self::filterOverrides($drivers);
        $args = [...$workTree, 'status', '--porcelain', '-z', '--untracked-files=all'];
        $result = self::runGitAllowFail($exec, [...$overrides, ...$args], $repoDir);
        if ($result['exitCode'] !== 0) {
            return ['failure' => ['args' => $args, 'original' => $result, 'retried' => null, 'drivers' => $drivers]];
        }

        return ['status' => ['entries' => self::parsePorcelainZ($result['stdout']), 'overrides' => $overrides, 'drivers' => $drivers]];
    }

    /** @param array{args:list<string>,original:GitExecResult,retried:?GitExecResult,drivers:list<string>} $failure */
    private static function describeStatusFailure(array $failure): string
    {
        $detail = static function (array $r): string {
            $raw = trim($r['stderr']) !== '' ? trim($r['stderr']) : (trim($r['stdout']) !== '' ? trim($r['stdout']) : '(no output)');

            return implode(' ', explode("\n", $raw));
        };
        if ($failure['retried'] === null) {
            return 'git status --porcelain failed: '.$detail($failure['original']);
        }

        return 'git status --porcelain failed ('.$detail($failure['original']).'), and failed again with the content filter(s) '.implode(', ', $failure['drivers']).' disabled ('.$detail($failure['retried']).')';
    }

    /**
     * @param  list<string>  $drivers
     * @param  GitExecResult  $original
     * @param  GitExecResult  $retried
     */
    private static function filterError(string $repoPath, string $step, array $drivers, array $original, array $retried): RuntimeException
    {
        $detail = static function (array $r): string {
            $raw = trim($r['stderr']) !== '' ? trim($r['stderr']) : (trim($r['stdout']) !== '' ? trim($r['stdout']) : '(no output)');

            return implode(' ', explode("\n", $raw));
        };

        return new RuntimeException(
            "cannot checkpoint {$repoPath}: {$step} failed under the content filter(s) "
            .implode(', ', $drivers).' ('.$detail($original).'), and failed again with those filters '
            .'disabled ('.$detail($retried).'). The uncommitted work is NOT archived. Install the filter\'s '
            .'tool (git-lfs is the usual one) in the archival environment, or resolve the error above — '
            .'committing now would archive content that only some files\' filters had processed.',
        );
    }

    /** @param GitExec $exec */
    private static function readConfig(callable $exec, string $repoPath, string $key): string
    {
        $res = self::runGitAllowFail($exec, ['config', '--get', $key], $repoPath);

        return $res['exitCode'] === 0 ? trim($res['stdout']) : '';
    }

    /** @param GitExec $exec */
    private static function assertNoOperationInProgress(callable $exec, string $repoPath): void
    {
        $args = ['rev-parse'];
        foreach (self::IN_PROGRESS_STATES as $s) {
            $args[] = '--git-path';
            $args[] = $s['entry'];
        }
        $result = self::runGit($exec, $args, $repoPath);
        $paths = array_values(array_filter(array_map('trim', explode("\n", $result['stdout'])), static fn (string $l): bool => $l !== ''));
        if (count($paths) !== count(self::IN_PROGRESS_STATES)) {
            throw self::gitError($args, $result, $repoPath);
        }
        foreach (self::IN_PROGRESS_STATES as $idx => $state) {
            $statePath = self::resolvePath($repoPath, $paths[$idx]);
            if (file_exists($statePath)) {
                throw new RuntimeException(
                    "cannot checkpoint {$repoPath}: a {$state['operation']} is in progress ({$statePath} exists). "
                    ."An unfinished {$state['operation']} is unfinished USER WORK, not a checkpoint — committing now "
                    ."would commit conflict markers and a half-applied state onto the user's branch. "
                    ."Finish or abandon it first ({$state['howToFinish']}), then archive.",
                );
            }
        }
    }

    /**
     * @param  GitExec  $exec
     * @param  array<string,true>  $skipDirs
     * @param  list<array{dir:string,depth:int,nominate:bool}>  $seeds
     * @return array{repoDirs:list<array{dir:string,depth:int,bareCandidate:bool}>,unreadable:list<UnreadableRepo>}
     */
    private static function findRepoDirs(callable $exec, string $workspaceRoot, array $skipDirs, int $maxDepth, array $seeds): array
    {
        $repoDirs = [];
        $unreadable = [];
        $queue = $seeds;
        $head = 0;

        while ($head < count($queue)) {
            $seed = $queue[$head++];
            $dir = $seed['dir'];
            $depth = $seed['depth'];
            $nominate = $seed['nominate'];

            $entries = self::scanDirectoryEntries($dir);
            if ($entries === null) {
                if (file_exists($dir) && is_dir($dir)) {
                    $unreadable[] = [
                        'path' => self::toWorkspacePath($workspaceRoot, $dir) ?? '.',
                        'reason' => self::UNREADABLE_REASONS['unreadableDirectory'].": cannot read directory {$dir}",
                    ];
                }

                continue;
            }

            $hasDotGit = false;
            foreach ($entries as $e) {
                if ($e['name'] === '.git') {
                    $hasDotGit = true;
                    break;
                }
            }

            if ($nominate && $hasDotGit) {
                $repoDirs[] = ['dir' => $dir, 'depth' => $depth, 'bareCandidate' => false];
            } elseif ($nominate && self::looksLikeBareRepo($entries)) {
                $repoDirs[] = ['dir' => $dir, 'depth' => $depth, 'bareCandidate' => true];

                continue;
            }

            $descendable = [];
            foreach ($entries as $e) {
                if ($e['isDir'] && ! $e['isLink'] && $e['name'] !== '.git') {
                    $descendable[] = $e;
                }
            }

            foreach ($entries as $e) {
                if (! $e['isLink'] || $e['name'] === '.git' || isset($skipDirs[$e['name']])) {
                    continue;
                }
                $linkPath = self::joinPath($dir, $e['name']);
                $reason = self::describeSymlinkedDirectory($exec, $workspaceRoot, $linkPath);
                if ($reason !== null) {
                    $unreadable[] = [
                        'path' => self::toWorkspacePath($workspaceRoot, $linkPath) ?? $e['name'],
                        'reason' => $reason,
                    ];
                }
            }

            if ($depth >= $maxDepth) {
                if ($descendable !== []) {
                    $n = count($descendable);
                    $noun = $n === 1 ? 'subdirectory' : 'subdirectories';
                    $unreadable[] = [
                        'path' => self::toWorkspacePath($workspaceRoot, $dir) ?? '.',
                        'reason' => self::UNREADABLE_REASONS['depthLimit'].": the walk stopped at maxDepth={$maxDepth} with {$n} {$noun} unexplored, so this search was NOT exhaustive. Raise maxDepth to search deeper.",
                    ];
                }

                continue;
            }

            foreach ($descendable as $e) {
                $childPath = self::joinPath($dir, $e['name']);
                if (isset($skipDirs[$e['name']])) {
                    self::probeSkippedDirectory($workspaceRoot, $childPath, $e['name'], $unreadable);

                    continue;
                }
                $queue[] = ['dir' => $childPath, 'depth' => $depth + 1, 'nominate' => true];
            }
        }

        return ['repoDirs' => $repoDirs, 'unreadable' => $unreadable];
    }

    /**
     * @param  list<UnreadableRepo>  $unreadable
     */
    private static function probeSkippedDirectory(string $workspaceRoot, string $skippedDir, string $skippedName, array &$unreadable): void
    {
        $queue = [['dir' => $skippedDir, 'depth' => 0]];
        $head = 0;

        while ($head < count($queue)) {
            $item = $queue[$head++];
            $dir = $item['dir'];
            $depth = $item['depth'];

            $entries = self::scanDirectoryEntries($dir);
            if ($entries === null) {
                if (file_exists($dir) && is_dir($dir)) {
                    $unreadable[] = [
                        'path' => self::toWorkspacePath($workspaceRoot, $dir) ?? '.',
                        'reason' => self::UNREADABLE_REASONS['unreadableDirectory'].": cannot read directory {$dir}",
                    ];
                }

                continue;
            }

            $hasDotGit = false;
            foreach ($entries as $e) {
                if ($e['name'] === '.git') {
                    $hasDotGit = true;
                    break;
                }
            }
            if ($hasDotGit || self::looksLikeBareRepo($entries)) {
                $unreadable[] = [
                    'path' => self::toWorkspacePath($workspaceRoot, $dir) ?? '.',
                    'reason' => self::UNREADABLE_REASONS['skippedDirectory'].": a parent directory named '{$skippedName}' is in skipDirs, so this repository was NOT searched and will NOT be archived. Re-run discoverRepos with a narrower skipDirs if it holds user work.",
                ];

                continue;
            }

            if ($depth >= self::SKIPPED_PROBE_DEPTH) {
                continue;
            }

            foreach ($entries as $e) {
                if ($e['isDir'] && ! $e['isLink'] && $e['name'] !== '.git') {
                    $queue[] = ['dir' => self::joinPath($dir, $e['name']), 'depth' => $depth + 1];
                }
            }
        }
    }

    /** @param GitExec $exec */
    private static function describeSymlinkedDirectory(callable $exec, string $workspaceRoot, string $linkPath): ?string
    {
        if (! @file_exists($linkPath) || ! @is_dir($linkPath)) {
            return null;
        }
        if (! @is_readable($linkPath)) {
            return self::UNREADABLE_REASONS['symlinkedDirectory'].': a symlink whose target could not be listed, so whatever it points at was NOT searched and will NOT be archived.';
        }

        $realRoot = self::realPath($exec, $workspaceRoot);
        $realTarget = self::realPath($exec, $linkPath);
        if ($realRoot !== null && $realTarget !== null) {
            if (self::isInside($realRoot, $realTarget)) {
                return null;
            }

            return self::UNREADABLE_REASONS['symlinkedDirectory'].": a symlinked directory pointing OUTSIDE the workspace ({$realTarget}). Symlinks are never followed, so its contents were NOT searched and are NOT archived — the restored workspace will hold a dangling link. Archive the target separately, or confirm it holds no user work.";
        }

        return self::UNREADABLE_REASONS['symlinkedDirectory'].': a symlinked directory whose target could not be resolved, so it cannot be shown to lie inside the workspace. It was NOT searched.';
    }

    /**
     * @param  GitExec  $exec
     * @return DiscoveredRepo|null
     */
    private static function describeRepo(callable $exec, string $workspaceRoot, string $repoDir, bool $bareCandidate): ?array
    {
        $observed = self::readRepoLayout($exec, $repoDir);
        if (isset($observed['error'])) {
            throw new RuntimeException("git rev-parse failed in {$repoDir}: {$observed['error']}");
        }
        $layout = $observed['layout'];
        if ($bareCandidate && ! $layout['bare']) {
            return null;
        }

        $bare = $layout['bare'];
        $head = self::runGitAllowFail($exec, ['rev-parse', '--verify', 'HEAD'], $repoDir);
        $headSha = ($head['exitCode'] === 0 && trim($head['stdout']) !== '') ? trim($head['stdout']) : null;

        $sym = self::runGitAllowFail($exec, ['symbolic-ref', '--quiet', '--short', 'HEAD'], $repoDir);
        $branch = ($sym['exitCode'] === 0 && trim($sym['stdout']) !== '') ? trim($sym['stdout']) : null;

        $remoteOutput = self::runGit($exec, ['remote', '-v'], $repoDir);
        $statusOutput = $bare ? null : self::readStatus($exec, $repoDir, $layout['workTree']);
        if ($statusOutput !== null && isset($statusOutput['failure'])) {
            throw new RuntimeException(self::describeStatusFailure($statusOutput['failure'])." (in {$repoDir})");
        }

        $remotes = self::parseRemotes($remoteOutput['stdout']);
        $remotesContainingHead = [];
        if ($headSha !== null) {
            foreach ($remotes as $remote) {
                $contained = self::runGit(
                    $exec,
                    ['for-each-ref', '--contains', $headSha, '--count=1', '--format=%(refname)', "refs/remotes/{$remote['name']}/"],
                    $repoDir,
                );
                if (trim($contained['stdout']) !== '') {
                    $remotesContainingHead[] = $remote['name'];
                }
            }
        }

        return [
            'path' => self::toWorkspacePath($workspaceRoot, $repoDir) ?? '.',
            'headSha' => $headSha,
            'branch' => $branch,
            'remotes' => $remotes,
            'bare' => $bare,
            'dirty' => $statusOutput !== null && $statusOutput['status']['entries'] !== [],
            'headOnRemoteTrackingRef' => $remotesContainingHead !== [],
            'remotesContainingHead' => $remotesContainingHead,
        ];
    }

    /** @return list<GitRemote> */
    private static function parseRemotes(string $stdout): array
    {
        /** @var array<string,string> $remotes */
        $remotes = [];
        foreach (explode("\n", $stdout) as $line) {
            $tab = strpos($line, "\t");
            if ($tab === false || $tab <= 0) {
                continue;
            }
            $name = substr($line, 0, $tab);
            $url = preg_replace('/\s+\((?:fetch|push)\)\s*$/', '', substr($line, $tab + 1)) ?? '';
            if ($url !== '' && ! isset($remotes[$name])) {
                $remotes[$name] = $url;
            }
        }
        $out = [];
        foreach ($remotes as $name => $url) {
            $out[] = ['name' => $name, 'url' => $url];
        }

        return $out;
    }

    /** @return list<array{name:string,isFile:bool,isDir:bool,isLink:bool}>|null */
    private static function scanDirectoryEntries(string $dir): ?array
    {
        $names = @scandir($dir);
        if (! is_array($names)) {
            return null;
        }
        $out = [];
        foreach ($names as $name) {
            if ($name === '.' || $name === '..') {
                continue;
            }
            $full = self::joinPath($dir, $name);
            $isLink = @is_link($full);
            $isDir = ! $isLink && @is_dir($full);
            $isFile = ! $isLink && @is_file($full);
            $out[] = ['name' => $name, 'isFile' => $isFile, 'isDir' => $isDir, 'isLink' => $isLink];
        }

        return $out;
    }

    /** @param list<array{name:string,isFile:bool,isDir:bool,isLink:bool}> $entries */
    private static function looksLikeBareRepo(array $entries): bool
    {
        $head = false;
        $objects = false;
        foreach ($entries as $e) {
            if ($e['name'] === 'HEAD' && ($e['isFile'] || $e['isLink'])) {
                $head = true;
            } elseif ($e['name'] === 'objects' && ($e['isDir'] || $e['isLink'])) {
                $objects = true;
            }
        }

        return $head && $objects;
    }

    /**
     * @param  array{path:string}  $a
     * @param  array{path:string}  $b
     */
    private static function byWorkspacePath(array $a, array $b): int
    {
        if ($a['path'] === $b['path']) {
            return 0;
        }
        if ($a['path'] === '.') {
            return -1;
        }
        if ($b['path'] === '.') {
            return 1;
        }

        return strcmp($a['path'], $b['path']);
    }

    /** @return array{kind:'offsite'}|array{kind:'local',path:string}|array{kind:'undecidable'} */
    private static function classifyRemoteUrl(string $url): array
    {
        $trimmed = trim($url);
        if ($trimmed === '') {
            return ['kind' => 'undecidable'];
        }
        if (preg_match('/^([A-Za-z][A-Za-z0-9+.-]*):\/\//', $trimmed, $m) === 1) {
            if (strtolower($m[1]) !== 'file') {
                return ['kind' => 'offsite'];
            }
            $afterScheme = substr($trimmed, strlen($m[0]));
            $firstSlash = strpos($afterScheme, '/');
            $path = $firstSlash === false ? '' : substr($afterScheme, $firstSlash);
            if ($path === '') {
                return ['kind' => 'undecidable'];
            }
            if (preg_match('/%(?![0-9a-fA-F]{2})/', $path) === 1) {
                return ['kind' => 'undecidable'];
            }

            return ['kind' => 'local', 'path' => rawurldecode($path)];
        }
        $colon = strpos($trimmed, ':');
        $slash = strpos($trimmed, '/');
        if ($colon !== false && ($slash === false || $colon < $slash)) {
            return ['kind' => 'offsite'];
        }

        return ['kind' => 'local', 'path' => $trimmed];
    }

    private static function isInside(string $workspaceRoot, string $candidate): bool
    {
        $rel = self::relativePath(self::normalizePath($workspaceRoot), self::normalizePath($candidate));

        return $rel === '' || (! str_starts_with($rel, '/') && $rel !== '..' && ! str_starts_with($rel, '../'));
    }

    /** @param GitExec $exec */
    private static function isInsideResolved(callable $exec, string $workspaceRoot, string $candidate): string
    {
        if (self::isInside($workspaceRoot, $candidate)) {
            return 'inside';
        }
        $realRoot = self::realPath($exec, $workspaceRoot);
        $realCandidate = self::realPath($exec, $candidate);
        if ($realRoot === null || $realCandidate === null) {
            return 'unknown';
        }

        return self::isInside($realRoot, $realCandidate) ? 'inside' : 'outside';
    }

    /** @return list<array{sha:string,name:string}> */
    private static function parseBundleRefs(string $stdout): array
    {
        $refs = [];
        foreach (explode("\n", $stdout) as $line) {
            $trimmed = trim($line);
            $space = strpos($trimmed, ' ');
            if ($space === false || $space <= 0) {
                continue;
            }
            $refs[] = [
                'sha' => substr($trimmed, 0, $space),
                'name' => trim(substr($trimmed, $space + 1)),
            ];
        }

        return $refs;
    }

    private static function toBranchRef(string $branch): string
    {
        if (trim($branch) === '') {
            throw new RuntimeException(
                'cannot restore: options.headBranch was empty. Pass the source repo\'s branch '
                .'(DiscoveredRepo.branch), or omit it entirely for a detached/unborn HEAD.',
            );
        }

        return str_starts_with($branch, 'refs/') ? $branch : "refs/heads/{$branch}";
    }

    /** @param GitExec $exec */
    private static function resetHard(callable $exec, string $destination): void
    {
        $args = ['reset', '--hard', '--quiet'];
        $result = self::runGitAllowFail($exec, $args, $destination);
        if ($result['exitCode'] === 0) {
            return;
        }
        $overrides = self::filterOverrides(self::configuredFilterDrivers($exec, $destination));
        if ($overrides === []) {
            throw self::gitError($args, $result, $destination);
        }
        $retried = self::runGitAllowFail($exec, [...$overrides, ...$args], $destination);
        if ($retried['exitCode'] !== 0) {
            throw self::gitError([...$overrides, ...$args], $retried, $destination);
        }
    }

    private static function assertEmptyDestination(string $destination): void
    {
        if (! file_exists($destination) && ! is_link($destination)) {
            return;
        }
        if (! is_dir($destination) || ! is_readable($destination)) {
            throw new RuntimeException(
                "cannot restore into {$destination}: the destination could not be inspected. "
                .'Restoring over a path this process cannot read risks overwriting whatever is there.',
            );
        }
        $entries = @scandir($destination);
        if (! is_array($entries)) {
            throw new RuntimeException("cannot restore into {$destination}: the destination could not be inspected.");
        }
        $visible = array_values(array_filter($entries, static fn (string $e): bool => $e !== '.' && $e !== '..'));
        if ($visible !== []) {
            $n = count($visible);
            $noun = $n === 1 ? 'entry' : 'entries';
            throw new RuntimeException(
                "cannot restore into {$destination}: the destination already exists and is not empty ({$n} {$noun}). "
                .'Restore into a new path — in a polyrepo workspace, restore parents before children.',
            );
        }
    }

    /** @param GitExec $exec */
    private static function assertDirectory(callable $exec, string $path, string $label): void
    {
        $probe = self::runProgram($exec, 'find', [$path, '-maxdepth', '0', '-type', 'd', '-print']);
        if ($probe['exitCode'] !== 0 || trim($probe['stdout']) === '') {
            $raw = trim($probe['stderr']) !== '' ? trim($probe['stderr']) : (trim($probe['stdout']) !== '' ? trim($probe['stdout']) : '(no output)');
            $msg = implode(' ', explode("\n", $raw));
            throw new RuntimeException(
                "cannot verify workspace reconstruction: {$label} {$path} could not be confirmed as a readable directory ({$msg}). "
                ."This check needs a working 'find' in the executor's environment — without it the independent enumeration would silently report that nothing is unarchived.",
            );
        }
    }

    /**
     * @param  GitExec  $exec
     * @return array{facts:array{bare:bool,gitDir:string,detachedWorkTree:?string,headSha:?string,head:string,refs:list<string>,files:?list<string>,status:?list<string>,unattestable:list<string>,lostModes:list<string>}}|array{error:string}
     */
    private static function readRepoFacts(callable $exec, string $repoDir, bool $workingTree): array
    {
        try {
            $observed = self::readRepoLayout($exec, $repoDir);
            if (isset($observed['error'])) {
                return $observed;
            }
            $layout = $observed['layout'];

            $head = self::runGitAllowFail($exec, ['rev-parse', '--verify', 'HEAD'], $repoDir);
            $sym = self::runGitAllowFail($exec, ['symbolic-ref', '--quiet', '--short', 'HEAD'], $repoDir);
            $refs = self::runGitAllowFail($exec, ['for-each-ref', '--format=%(objectname) %(refname)'], $repoDir);
            if ($refs['exitCode'] !== 0) {
                $err = implode(' ', explode("\n", trim($refs['stderr']) ?: '(no output)'));

                return ['error' => "git for-each-ref failed: {$err}"];
            }

            $files = null;
            if (! $layout['bare']) {
                $listed = self::runGitAllowFail($exec, [...$layout['workTree'], 'ls-files', '-s', '-z'], $repoDir);
                if ($listed['exitCode'] !== 0) {
                    $err = implode(' ', explode("\n", trim($listed['stderr']) ?: '(no output)'));

                    return ['error' => "git ls-files -s failed: {$err}"];
                }
                $files = array_values(array_filter(explode("\0", $listed['stdout']), static fn (string $e): bool => trim($e) !== ''));
            }

            $statusEntries = null;
            if (! $layout['bare']) {
                $status = self::readStatus($exec, $repoDir, $layout['workTree']);
                if (isset($status['failure'])) {
                    return ['error' => self::describeStatusFailure($status['failure'])];
                }
                $statusEntries = $status['status']['entries'];
            }

            return [
                'facts' => [
                    'bare' => $layout['bare'],
                    'gitDir' => $layout['gitDir'],
                    'detachedWorkTree' => $layout['detachedWorkTree'],
                    'headSha' => ($head['exitCode'] === 0 && trim($head['stdout']) !== '') ? trim($head['stdout']) : null,
                    'head' => $sym['exitCode'] === 0 ? 'branch:'.trim($sym['stdout']) : 'detached',
                    'refs' => array_values(array_filter(explode("\n", $refs['stdout']), static fn (string $l): bool => trim($l) !== '')),
                    'files' => $files,
                    'status' => $statusEntries,
                    'unattestable' => $workingTree && ! $layout['bare'] ? self::readUnattestablePaths($exec, $repoDir, $layout['workTree']) : [],
                    'lostModes' => $workingTree && $files !== null ? self::readLostModes($exec, $repoDir, $files) : [],
                ],
            ];
        } catch (Throwable $e) {
            return ['error' => $e->getMessage()];
        }
    }

    /**
     * @param  GitExec  $exec
     * @param  list<string>  $workTree
     * @return list<string>
     */
    private static function readUnattestablePaths(callable $exec, string $repoDir, array $workTree): array
    {
        $listed = self::runGitAllowFail($exec, [...$workTree, 'ls-files', '-v', '-z'], $repoDir);
        if ($listed['exitCode'] !== 0) {
            $err = implode(' ', explode("\n", trim($listed['stderr']) ?: '(no output)'));
            throw new RuntimeException("git ls-files -v failed: {$err}");
        }
        $hidden = [];
        foreach (explode("\0", $listed['stdout']) as $record) {
            if (strlen($record) < 3 || $record[1] !== ' ') {
                continue;
            }
            $tag = $record[0];
            if ($tag === 'S' || ($tag >= 'a' && $tag <= 'z')) {
                $hidden[] = substr($record, 2);
            }
        }

        return $hidden;
    }

    /**
     * @param  GitExec  $exec
     * @param  list<string>  $files
     * @return list<string>
     */
    private static function readLostModes(callable $exec, string $repoDir, array $files): array
    {
        $fileMode = self::runGitAllowFail($exec, ['config', '--get', 'core.fileMode'], $repoDir);
        if ($fileMode['exitCode'] !== 0 || trim($fileMode['stdout']) !== 'false') {
            return [];
        }
        $executable = self::runProgram($exec, 'find', [$repoDir, '-name', '.git', '-prune', '-o', '-type', 'f', '-perm', '-u+x', '-print0']);
        if ($executable['exitCode'] !== 0) {
            $err = implode(' ', explode("\n", trim($executable['stderr']) ?: '(no output)'));
            throw new RuntimeException(
                "this repository ignores file modes (core.fileMode=false) and the working tree's executable bits could not be observed ({$err}), so it cannot be said that no executable bit would be lost",
            );
        }
        $nonExecutable = [];
        foreach ($files as $line) {
            if (str_starts_with($line, '100644 ')) {
                $tab = strpos($line, "\t");
                if ($tab !== false) {
                    $nonExecutable[substr($line, $tab + 1)] = true;
                }
            }
        }
        $lost = [];
        foreach (explode("\0", $executable['stdout']) as $path) {
            if ($path === '') {
                continue;
            }
            $wp = self::toWorkspacePath($repoDir, $path);
            if ($wp !== null && $wp !== '.' && isset($nonExecutable[$wp])) {
                $lost[] = $wp;
            }
        }

        return $lost;
    }

    /**
     * @param  GitExec  $exec
     * @return array{repoPaths:array<string,true>,incomplete:?string}
     */
    private static function enumerateRepos(callable $exec, string $workspaceRoot): array
    {
        $found = self::runProgram($exec, 'find', [
            $workspaceRoot,
            '-depth',
            '(',
            '-name', '.git',
            '-o',
            '-name', 'HEAD',
            '-o',
            '-name', 'objects',
            '-o',
            '-path', self::toLiteralFindPattern($workspaceRoot),
            ')',
            '-print0',
        ]);
        $records = array_values(array_filter(explode("\0", $found['stdout']), static fn (string $e): bool => $e !== ''));
        /** @var array<string,true> $repoPaths */
        $repoPaths = [];
        /** @var array<string,array<string,true>> $bareMarkers */
        $bareMarkers = [];

        foreach ($records as $entry) {
            $wp = self::toWorkspacePath($workspaceRoot, $entry);
            if ($wp === null || $wp === '.') {
                continue;
            }
            $segments = explode('/', $wp);
            $name = array_pop($segments);
            $parentPath = $segments === [] ? '.' : implode('/', $segments);

            if ($name === '.git') {
                if (! self::isGitOwnedPath($parentPath)) {
                    $repoPaths[$parentPath] = true;
                }

                continue;
            }
            if (self::isGitOwnedPath($parentPath)) {
                continue;
            }
            $bareMarkers[$parentPath][$name] = true;
        }

        foreach ($bareMarkers as $path => $markers) {
            $hasAll = true;
            foreach (self::BARE_MARKERS as $marker) {
                if (! isset($markers[$marker])) {
                    $hasAll = false;
                    break;
                }
            }
            if ($hasAll) {
                $repoPaths[$path] = true;
            }
        }

        $lastRecord = $records !== [] ? $records[count($records) - 1] : null;
        $truncated = $lastRecord !== $workspaceRoot;

        $incomplete = null;
        if ($found['exitCode'] !== 0) {
            $err = implode(' ', explode("\n", trim($found['stderr']) ?: '(no output)'));
            $incomplete = "find exited {$found['exitCode']}: {$err}";
        } elseif ($truncated) {
            $incomplete = "the walk's output did not end with its own start path ({$workspaceRoot}), so it was truncated in transit — the executor capped it, and an incomplete list of repositories would read as \"nothing else is unarchived\"";
        }

        return ['repoPaths' => $repoPaths, 'incomplete' => $incomplete];
    }

    /**
     * @param  GitExec  $exec
     * @param  array<string,string>  $archivedBareRepos
     */
    private static function belongsToArchivedBareRepo(callable $exec, string $workspaceRoot, string $repoPath, array $archivedBareRepos): bool
    {
        $enclosing = [];
        foreach ($archivedBareRepos as $barePath => $bareGitDir) {
            if ($barePath === '.' || str_starts_with($repoPath, $barePath.'/')) {
                $enclosing[] = $bareGitDir;
            }
        }
        if ($enclosing === []) {
            return false;
        }
        $gitDir = self::runGitAllowFail($exec, ['rev-parse', '--absolute-git-dir'], self::joinPath($workspaceRoot, $repoPath));
        if ($gitDir['exitCode'] !== 0) {
            return false;
        }

        return in_array(trim($gitDir['stdout']), $enclosing, true);
    }

    /** @param GitExec $exec */
    private static function isProvablyEmptyRepo(callable $exec, string $repoDir): bool
    {
        try {
            $refs = self::runGitAllowFail($exec, ['for-each-ref', '--count=1', '--format=%(refname)'], $repoDir);
            if ($refs['exitCode'] !== 0 || trim($refs['stdout']) !== '') {
                return false;
            }
            $head = self::runGitAllowFail($exec, ['rev-parse', '--verify', 'HEAD'], $repoDir);
            if ($head['exitCode'] === 0) {
                return false;
            }
            $observed = self::readRepoLayout($exec, $repoDir);
            if (isset($observed['error'])) {
                return false;
            }
            if ($observed['layout']['bare']) {
                return $observed['layout']['detachedWorkTree'] === null;
            }
            $status = self::readStatus($exec, $repoDir, $observed['layout']['workTree']);

            return ! isset($status['failure']) && $status['status']['entries'] === [];
        } catch (Throwable) {
            return false;
        }
    }

    private static function isGitOwnedPath(string $path): bool
    {
        $segments = explode('/', $path);
        if ($segments[count($segments) - 1] === '.git') {
            return true;
        }
        $gitIndex = array_search('.git', $segments, true);

        return $gitIndex !== false && in_array($segments[$gitIndex + 1] ?? '', self::GIT_OWNED_SUBDIRECTORIES, true);
    }

    private static function toLiteralFindPattern(string $path): string
    {
        return preg_replace('/([\\\\*?\\[\\]])/', '\\\\$1', $path) ?? $path;
    }

    /**
     * @param  list<string>  $lines
     * @return array<string,string>
     */
    private static function toRefMap(array $lines): array
    {
        $refs = [];
        foreach ($lines as $line) {
            $space = strpos($line, ' ');
            if ($space !== false && $space > 0) {
                $refs[substr($line, $space + 1)] = substr($line, 0, $space);
            }
        }

        return $refs;
    }

    /**
     * @param  list<string>  $lines
     * @return array<string,string>
     */
    private static function toFileMap(array $lines): array
    {
        $files = [];
        foreach ($lines as $line) {
            $tab = strpos($line, "\t");
            if ($tab !== false && $tab > 0) {
                $files[substr($line, $tab + 1)] = substr($line, 0, $tab);
            }
        }

        return $files;
    }

    private static function toWorkspacePath(string $workspaceRoot, string $absolutePath): ?string
    {
        $rel = self::relativePath(self::normalizePath($workspaceRoot), self::normalizePath($absolutePath));
        if ($rel === '') {
            return '.';
        }
        if (str_starts_with($rel, '/') || $rel === '..' || str_starts_with($rel, '../')) {
            return null;
        }

        return $rel;
    }

    private static function joinPath(string $a, string $b): string
    {
        return rtrim($a, '/').'/'.ltrim($b, '/');
    }

    private static function resolvePath(string $base, string $target): string
    {
        if (str_starts_with($target, '/')) {
            return self::normalizePath($target);
        }

        return self::normalizePath(self::joinPath($base, $target));
    }

    private static function normalizePath(string $path): string
    {
        $isAbs = str_starts_with($path, '/');
        $parts = explode('/', $path);
        $stack = [];
        foreach ($parts as $part) {
            if ($part === '' || $part === '.') {
                continue;
            }
            if ($part === '..') {
                if ($stack !== [] && $stack[count($stack) - 1] !== '..') {
                    array_pop($stack);
                } elseif (! $isAbs) {
                    $stack[] = '..';
                }

                continue;
            }
            $stack[] = $part;
        }

        return ($isAbs ? '/' : '').implode('/', $stack);
    }

    private static function relativePath(string $from, string $to): string
    {
        $fromParts = $from === '/' ? [] : explode('/', trim($from, '/'));
        $toParts = $to === '/' ? [] : explode('/', trim($to, '/'));
        $i = 0;
        $max = min(count($fromParts), count($toParts));
        while ($i < $max && $fromParts[$i] === $toParts[$i]) {
            $i++;
        }
        $up = array_fill(0, count($fromParts) - $i, '..');
        $down = array_slice($toParts, $i);

        return implode('/', array_merge($up, $down));
    }
}
