<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Client\Factory;
use Illuminate\Http\Client\Request;
use Illuminate\Http\Client\RequestException;
use Molecule\Bonds;
use Molecule\Core\GitProvider;
use Molecule\Providers\GiteaHost;
use Molecule\Providers\GitHost;
use Molecule\Providers\GitHubHost;
use Molecule\Providers\GitLabHost;
use Molecule\Providers\SmolForgeHost;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class GitHostsTest extends TestCase
{
    public function test_github(): void
    {
        $this->compare('github', GitHubHost::class);
    }

    public function test_gitlab(): void
    {
        $this->compare('gitlab', GitLabHost::class);
    }

    public function test_gitea(): void
    {
        $this->compare('gitea', GiteaHost::class);
    }

    public function test_smolforge(): void
    {
        $this->compare('smolforge', SmolForgeHost::class);
    }

    /** @param class-string<GitHost> $type */
    private function compare(string $kind, string $type): void
    {
        $node = new Process(['node', __DIR__.'/published/git-hosts.mjs']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$kind];
        $registry = new GitProvider(new Bonds);
        foreach ($ref['cases'] as $case) {
            $http = new Factory;
            $http->preventStrayRequests();
            $http->fake(static function (Request $request) use ($case) {
                self::assertSame('GET', $request->method());
                self::assertSame($case['request']['url'], $request->url());
                foreach ($case['request']['headers'] as $key => $value) {
                    self::assertSame([$value], $request->header($key));
                }
                if ($case['input']['token'] === null) {
                    self::assertFalse($request->hasHeader('Authorization'));
                }

                return Factory::response($case['data'], $case['status']);
            });
            $host = new $type($http);
            $registry->registerGitProvider($host);
            self::assertSame($host, $registry->requireGitProvider($kind));
            self::assertSame($ref['metadata'], get_object_vars($host));
            try {
                $result = $host->{$case['method']}($case['input']);
                self::assertArrayHasKey('result', $case);
                self::assertSame($case['result'], $result);
            } catch (RequestException $error) {
                self::assertSame($case['http'] ?? null, $error->response->status());
            } catch (\InvalidArgumentException $error) {
                self::assertSame($case['error'] ?? null, $error->getMessage());
            }
            $http->assertSentCount(isset($case['request']) ? 1 : 0);
        }
    }
}
