<?php

declare(strict_types=1);

namespace Molecule\Tests;

use LogicException;
use Molecule\Providers\QueueProvider;
use Molecule\Providers\ReceivedMessage;
use PHPUnit\Framework\TestCase;
use Revolt\EventLoop;
use RuntimeException;
use Symfony\Component\Process\Process;

final class QueueTest extends TestCase
{
    public function test_memory_lifecycle(): void
    {
        $node = new Process(['node', __DIR__.'/published/queue-memory.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $node->setTimeout(10)->mustRun();
        $p = new QueueProvider(options: ['handlerFailureRedeliveryDelaySeconds' => 0]);
        $q = $p->createQueue('main', ['fifo' => true, 'deadLetterQueue' => ['name' => 'dead', 'maxReceiveCount' => 1]]);
        $result = [$p->createQueue('main') === $q];
        $result[] = $q->sendBatch([
            ['id' => 'a', 'body' => 1, 'groupId' => 'g', 'deduplicationId' => 'abc'],
            ['id' => 'b', 'body' => 2, 'groupId' => 'g', 'deduplicationId' => 'abc'],
            ['id' => 'c', 'body' => 3, 'groupId' => 'g'],
            ['id' => 'd', 'body' => 4, 'groupId' => 'h'],
        ]);
        $leased = $q->receive();
        $result[] = array_column($leased, 'id');
        $leased[0]->nack();
        $leased[1]->ack();
        $result[] = $q->receive();
        $result[] = array_column($q->receive(), 'id');
        $result[] = array_map(static fn (ReceivedMessage $m) => [$m->id, $m->body], $p->queue('dead')->receive());
        $expired = $p->createQueue('expired', ['messageRetentionSeconds' => 0]);
        $expired->send(['body' => 1]);
        $result[] = $expired->receive();
        $result[] = $expired->size();
        $p->deleteQueue('main');
        try {
            $q->send(['body' => 0]);
            self::fail('Closed queue');
        } catch (LogicException $e) {
            $result[] = $e->getMessage();
        }
        $jobs = $p->queue('jobs');
        $jobs->send(['body' => 'task']);
        $timeout = EventLoop::delay(3, static function (): void {
            throw new RuntimeException('Queue timed out');
        });
        $stop = $jobs->subscribe(static function (ReceivedMessage $m) use (&$result, &$stop, $timeout): void {
            $result[] = [$m->body, $m->receiveCount];
            if ($m->receiveCount === 1) {
                throw new RuntimeException('retry');
            }
            EventLoop::cancel($timeout);
            if ($stop === null) {
                throw new RuntimeException('Subscription failed to start');
            }
            $stop();
        });
        EventLoop::run();
        $result[] = $jobs->size();
        $result[] = $p->listQueues();
        $p->close();
        $result[] = $p->listQueues();
        self::assertSame(json_decode($node->getOutput(), true, flags: JSON_THROW_ON_ERROR), $result);
    }
}
