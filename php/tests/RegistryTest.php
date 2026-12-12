<?php

declare(strict_types=1);

namespace Molecule\Tests;

use LogicException;
use Molecule\Bonds;
use Molecule\Core\Activity;
use Molecule\Core\ActivitySink;
use Molecule\Core\DeployTarget;
use Molecule\Core\GitProvider;
use Molecule\Core\Staging;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class RegistryTest extends TestCase
{
    /** @return array<mixed> */
    private static function reference(string $key): array
    {
        $node = new Process(['node', __DIR__.'/published/registries.mjs']);

        return json_decode($node->mustRun()->getOutput(), false, flags: JSON_THROW_ON_ERROR)->$key;
    }

    private static function missing(callable $call): string
    {
        try {
            $call();
        } catch (LogicException $error) {
            return $error->getMessage();
        }
        self::fail('Expected missing provider error');
    }

    public function test_staging(): void
    {
        $stage = new Staging(new Bonds);
        $expected = self::reference('stage');
        $actual = [$stage->hasProvider(), $stage->getProvider()];
        $stage->setProvider((object) ['id' => 'local']);
        array_push($actual, $stage->hasProvider(), $stage->getProvider());
        foreach (array_slice($expected, 4) as [$branch]) {
            $actual[] = [$branch, Staging::branchToSlug($branch), Staging::branchToSlug($branch, 8)];
        }
        self::assertSame(json_encode($expected), json_encode($actual));
    }

    public function test_git_and_deploy(): void
    {
        $bonds = new Bonds;
        $git = new GitProvider($bonds);
        $target = new DeployTarget($bonds);
        $providers = [$git->hasGitProvider('z'), self::missing(fn () => $git->requireGitProvider('z'))];
        $deployments = [$target::DEPLOY_TARGET_BOND_TYPE, $target->hasProvider('z'), $target->getProvider('z'), self::missing(fn () => $target->requireProvider('z'))];
        foreach (['z', 'a', 'z'] as $id) {
            $provider = (object) ['id' => $id, 'version' => count($providers)];
            $git->registerGitProvider($provider);
            $target->setProvider($id, $provider);
            $providers[] = $git->listGitProviders();
            $deployments[] = $target->listProviders();
        }
        array_push($deployments, $target->requireProvider('z'), $target->hasProvider('z'));
        array_push($providers, $git->getGitProvider('a'), $git->requireGitProvider('z'), self::missing(fn () => $git->requireGitProvider('other')));
        $git->clearGitProviders();
        $providers[] = $git->listGitProviders();
        self::assertSame(json_encode(self::reference('providers')), json_encode($providers));
        self::assertSame(json_encode(self::reference('deployments')), json_encode($deployments));
    }

    public function test_activity(): void
    {
        $bonds = new Bonds;
        $activity = new Activity($bonds);
        $sink = new class implements ActivitySink
        {
            /** @var list<mixed> */
            public array $events = [];

            public function record(array $event): void
            {
                $this->events[] = $event;
                throw new RuntimeException('sink');
            }

            /** @param array<string,mixed> $context */
            public function warn(string $message, array $context): void
            {
                $this->events[] = [$message, $context['eventId'], $context['eventType']];
            }
        };
        $sink->events = [$activity->hasSink(), $activity->getSink()];
        $event = ['id' => '1', 'type' => 'sample'];
        $activity->record($event);
        $bonds->bond('logger', $sink);
        $activity->setSink($sink);
        $sink->events[] = $activity->hasSink();
        $activity->record($event);
        self::assertSame(json_encode(self::reference('events')), json_encode($sink->events));
    }
}
