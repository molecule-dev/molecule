<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Config\Repository;
use Illuminate\Foundation\Application;
use LogicException;
use Molecule\Bond;
use Molecule\Bonds;
use Molecule\BondServiceProvider;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class BondTest extends TestCase
{
    public function test_published_registry(): void
    {
        /** @var list<non-empty-list<mixed>> $steps */
        $steps = [
            ['expectBond', 'cache'], ['expectBond', 'ai'], ['bond', 'ai', 'fast', 'first'],
            ['validateBonds'], ['require', 'ai'], ['require', 'ai', 'slow'],
            ['bond', 'cache', 'one'], ['bond', 'cache', 'two'], ['get', 'cache'],
            ['bond', 'ai', 'slow', 'second'], ['getAll', 'ai'], ['get', 'ai', 'fast'],
            ['configure', ['strict' => true]], ['bond', 'cache', 'three'], ['bond', 'ai', 'slow', 'third'],
            ['isBonded', 'ai', 'fast'], ['unbond', 'ai', 'fast'], ['unbond', 'ai', 'fast'],
            ['unexpectBond', 'ai'], ['validateBonds'], ['bond', 'cache', null],
            ['isBonded', 'cache'], ['unbondAll', 'ai'], ['getAll', 'ai'],
            ['bond', 'cache', 'new'], ['require', 'cache'], ['reset'], ['validateBonds'],
        ];
        $node = new Process(['node', __DIR__.'/published/registry.mjs']);
        $node->setInput(json_encode($steps, JSON_THROW_ON_ERROR))->mustRun();
        $registry = new Bonds;
        $actual = [];
        foreach ($steps as $step) {
            $method = array_shift($step);
            try {
                if ($method === 'configure') {
                    $registry->configure($step[0]['strict']);
                    $actual[] = null;
                } elseif ($method === 'getAll') {
                    $all = $registry->getAll('ai');
                    $actual[] = array_map(null, array_keys($all), array_values($all));
                } else {
                    $actual[] = $registry->$method(...$step);
                }
            } catch (LogicException $exception) {
                $actual[] = ['error' => $exception->getMessage()];
            }
        }
        self::assertSame(json_decode($node->getOutput(), true, flags: JSON_THROW_ON_ERROR), $actual);
    }

    public function test_container_and_facade_share_the_same_registry(): void
    {
        $app = new Application(dirname(__DIR__));
        $app->instance('config', new Repository(['bonds' => []]));
        $app->register(BondServiceProvider::class);
        Bond::setFacadeApplication($app);
        try {
            $provider = new \stdClass;
            Bond::bond('cache', $provider);
            self::assertSame($provider, $app->make(Bonds::class)->require('cache'));
        } finally {
            Bond::clearResolvedInstances();
            Bond::setFacadeApplication(null);
            Application::setInstance(null);
        }
    }

    public function test_late_binding(): void
    {
        $node = new Process(['node', __DIR__.'/published/bond-proxies.mjs']);
        $registry = new Bonds;
        $logger = $registry->getLogger();
        $analytics = $registry->getAnalytics();
        $calls = [];
        foreach ([null, 'first', 'second', null] as $tag) {
            if ($tag === null) {
                $registry->reset();
            } else {
                $provider = new class($tag, $calls)
                {
                    /** @param list<mixed> $calls */
                    public function __construct(private string $tag, private array &$calls) {}

                    /** @param list<mixed> $args */
                    public function __call(string $method, array $args): void
                    {
                        $this->calls[] = [$this->tag, $method, $args];
                    }
                };
                $registry->bond('logger', $provider);
                $registry->bond('analytics', $provider);
                foreach (['trace', 'debug', 'info', 'warn', 'error'] as $level) {
                    $logger->$level('hello', 7);
                }
            }
            $analytics->identify(['userId' => '1']);
            $analytics->track(['name' => 'help']);
            $analytics->page(['path' => '/']);
        }
        self::assertSame(json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR), $calls);
    }
}
