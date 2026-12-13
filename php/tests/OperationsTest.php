<?php

declare(strict_types=1);

namespace Molecule\Tests;

use LogicException;
use Molecule\Bonds;
use Molecule\Core\Analytics;
use Molecule\Core\Queue;
use Molecule\Core\QueueHandle;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class OperationsTest extends TestCase
{
    public function test_published_analytics_and_queue(): void
    {
        $bond = new Bonds;
        $analytics = new Analytics($bond);
        $queue = new Queue($bond);
        $calls = [];
        foreach ([$analytics, $queue] as $core) {
            $calls[] = $core->hasProvider();
            try {
                $core->getProvider();
                self::fail('Missing provider');
            } catch (LogicException $error) {
                $calls[] = $error->getMessage();
            }
        }
        $analytics->setProvider(new \stdClass);
        $analytics->reset();
        $analytics->flush();
        try {
            $analytics->group('no');
            self::fail('Unsupported group');
        } catch (LogicException $error) {
            $calls[] = $error->getMessage();
        }
        $provider = new class($calls)
        {
            /** @param list<mixed> $calls */
            public function __construct(private array &$calls) {}

            /** @param list<mixed> $args */
            public function __call(string $method, array $args): void
            {
                $this->calls[] = [$method, $args];
            }
        };
        $analytics->setProvider($provider);
        $calls[] = $analytics->hasProvider();
        $calls[] = $analytics->getProvider() === $provider;
        $analytics->identify(['userId' => '1']);
        $analytics->track(['name' => 'a']);
        $analytics->page(['path' => '/']);
        $analytics->group('g', ['size' => 2]);
        $analytics->reset();
        $analytics->flush();
        $sample = ['bond' => 'analytics', 'operation' => 'test', 'error' => str_repeat('bad', 200), 'detail' => str_repeat('d', 501)];
        foreach ([$sample['error'], 'different', null, ['name' => 'Failed', 'id' => 10], new \Error('broken')] as $error) {
            $analytics->trackBondFailure(['error' => $error] + $sample);
        }
        $analytics->resetBondFailureThrottleForTests();
        $analytics->trackBondFailure($sample);
        $queues = new class($calls) implements QueueHandle
        {
            /** @param list<mixed> $calls */
            public function __construct(private array &$calls) {}

            public function queue(string $name): self
            {
                $this->calls[] = $name;

                return $this;
            }

            /** @param array{body:mixed,id?:string,delaySeconds?:int,attributes?:array<string,mixed>,deduplicationId?:string} $message */
            public function send(array $message): string
            {
                $this->calls[] = $message;

                return $message['id'] ?? 'generated';
            }

            /** @param array<string,int> $options
             * @return list<object> */
            public function receive(array $options = []): array
            {
                $this->calls[] = $options;

                return [(object) ['id' => 'm']];
            }

            /** @param array<string,int> $options */
            public function subscribe(callable $handler, array $options = []): callable
            {
                $this->calls[] = $options;
                $handler((object) ['id' => 'm']);

                return function (): void {
                    $this->calls[] = 'stop';
                };
            }
        };
        $queue->setProvider($queues);
        $calls[] = $queue->hasProvider();
        $calls[] = $queue->getProvider() === $queues;
        $calls[] = $queue->queue('jobs') === $queues;
        $calls[] = $queue->send('jobs', ['id' => 'm', 'body' => 'abc']);
        $calls[] = $queue->receive('jobs', ['maxMessages' => 2]);
        $stop = $queue->subscribe('jobs', static function (\stdClass $m) use (&$calls): void {
            $calls[] = $m->id;
        }, ['visibilityTimeout' => 5]);
        $stop();
        $node = new Process(['node', __DIR__.'/published/operations.mjs']);
        self::assertJsonStringEqualsJsonString($node->mustRun()->getOutput(), json_encode($calls, JSON_THROW_ON_ERROR));
    }
}
