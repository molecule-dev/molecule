<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Providers\Connections;
use Molecule\Providers\ReceivedMessage;
use Molecule\Providers\RedisQueueProvider;
use PHPUnit\Framework\TestCase;
use Revolt\EventLoop;
use Symfony\Component\Process\Process;

final class RedisQueueTest extends TestCase
{
    /** @return array<mixed> */
    private static function node(string $name, string $mode): array
    {
        $p = new Process(['node', __DIR__.'/published/redis-queue.mjs', $name, $mode], null, ['LOG_LEVEL' => 'silent']);
        $p->setTimeout(20);
        self::assertSame(0, $p->run(), 'The published BullMQ adapter failed to '.$mode);

        return json_decode($p->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_interop(): void
    {
        if (! in_array(parse_url((string) getenv('REDIS_URL'), PHP_URL_HOST), ['localhost', '127.0.0.1'], true)) {
            self::markTestSkipped('Requires loopback Redis.');
        }
        $p = new RedisQueueProvider(Connections::redis(...));
        $name = 'contract-'.bin2hex(random_bytes(12));
        $q = $p->createQueue($name);
        try {
            $p->ping();
            $node = self::node($name, 'produce');
            self::assertSame(2, $node['size']);
            self::assertSame($node['names'], $p->listQueues());
            self::assertSame($node['size'], $q->size());
            $export = static fn (ReceivedMessage $m) => [$m->id, $m->receiptHandle, $m->body, $m->attributes, $m->receiveCount, $m->sentTimestamp?->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z')];
            self::assertSame($node['items'], array_map($export, $q->receive()));
            self::assertSame([], $q->receive(['maxMessages' => 0]));
            $q->receive()[0]->nack();
            self::assertSame($node['items'], array_map($export, $q->receive()));
            foreach ($q->receive() as $item) {
                $item->ack();
            }
            self::assertSame(0, self::node($name, 'inspect')['size']);
            $messages = [['id' => 'php-a', 'body' => ['hi' => true]], ['deduplicationId' => 'php-b', 'body' => 2, 'attributes' => ['via' => 'php']]];
            self::assertSame(['php-a', 'php-b'], $q->sendBatch($messages));
            self::assertSame('php-b', $q->send($messages[1]));
            $expected = array_map($export, $q->receive());
            self::assertCount(2, $expected);
            $result = self::node($name, 'consume');
            self::assertSame($expected, $result['items']);
            self::assertSame(0, $q->size());
            $q->send(['id' => 'subscriber', 'body' => 123, 'attributes' => ['from' => 'php']]);
            self::assertSame(['subscriber', 123, ['from' => 'php'], 1], self::node($name, 'work'));
            self::assertSame(0, $q->size());
            $q->send(['id' => 'retry', 'body' => 'work']);
            $attempts = [];
            $timer = EventLoop::delay(8, static fn () => throw new \RuntimeException('Retry deadline exceeded'));
            $cancel = $q->subscribe(static function (ReceivedMessage $m) use (&$attempts, &$cancel, $timer) {
                $attempts[] = $m->receiveCount;
                if (count($attempts) === 1) {
                    $m->nack();

                    return;
                }
                EventLoop::cancel($timer);
                if ($cancel !== null) {
                    $cancel();
                }
            });
            EventLoop::run();
            self::assertSame([1, 2], $attempts);
            self::assertSame(0, self::node($name, 'inspect')['size']);
            $q->send(['id' => 'delayed-task', 'delaySeconds' => 60, 'body' => true]);
            self::assertSame(1, self::node($name, 'inspect')['size']);
            self::assertSame([], $q->receive());
            $q->purge();
            self::assertSame(1, $q->size());
        } finally {
            $p->deleteQueue($name);
            self::assertSame([], $p->listQueues());
            $p->close();
        }
    }
}
