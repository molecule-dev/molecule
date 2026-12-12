<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Providers\RabbitProvider;
use Molecule\Providers\ReceivedMessage;
use PHPUnit\Framework\TestCase;
use Revolt\EventLoop;
use Symfony\Component\Process\Process;

final class RabbitTest extends TestCase
{
    public function test_rabbitmq(): void
    {
        $url = getenv('RABBITMQ_URL');
        if (! $url || ! in_array(parse_url($url, PHP_URL_HOST), ['localhost', '127.0.0.1'], true)) {
            self::markTestSkipped('Requires local RabbitMQ.');
        }
        $p = new RabbitProvider($url, 2);
        $name = 'contract-'.bin2hex(random_bytes(10));
        $q = $p->createQueue($name, ['messageRetentionSeconds' => 60]);
        try {
            self::assertSame($q, $p->queue($name));
            $messages = [['id' => 'a', 'body' => ['name' => 'mémo', 'items' => [1, 2]], 'attributes' => ['n' => 5, 'flag' => true]], ['id' => 'b', 'body' => 'text', 'attributes' => ['source' => 'php']]];
            $ids = $q->sendBatch($messages);
            self::assertSame(2, $q->size());
            $node = new Process(['node', __DIR__.'/published/rabbitmq.mjs', $name], null, ['LOG_LEVEL' => 'silent']);
            $node->setTimeout(15);
            self::assertSame(0, $node->run(), 'The npm provider could not exchange messages with RabbitMQ.');
            $c = json_decode($node->getOutput(), true, flags: JSON_THROW_ON_ERROR);
            self::assertSame(2, $c['initial']);
            self::assertSame($ids, $c['ids']);
            self::assertSame($c['queues'], $p->listQueues());
            self::assertSame($c['size'], $q->size());
            [$a,$b] = $q->receive(['maxMessages' => 2]);
            $a->nack();
            $a->ack();
            $b->ack();
            $b->nack();
            [$again] = $q->receive();
            $again->ack();
            self::assertSame($c['messages'], array_map(fn (ReceivedMessage $m) => [$m->id, $m->body, $m->attributes, $m->receiveCount, $m->sentTimestamp], [$a, $b, $again]));
            self::assertSame(0, $q->size());
            $q->send(['body' => 'delay', 'delaySeconds' => 1]);
            self::assertSame([], $q->receive());
            $until = microtime(true) + 5;
            while (! $q->size() && microtime(true) < $until) {
                usleep(25000);
            }
            $delayed = $q->receive();
            self::assertCount(1, $delayed);
            self::assertSame('delay', $delayed[0]->body);
            $delayed[0]->ack();
            $q->send(['body' => 'purge']);
            $q->purge();
            self::assertSame(0, $q->size());
            $q->sendBatch([['body' => 'retry'], ['body' => 'stop']]);
            $events = [];
            $timeout = EventLoop::delay(5, static function () {
                throw new \RuntimeException('RabbitMQ subscriber timeout');
            });
            $stop = $q->subscribe(static function (ReceivedMessage $m) use (&$events, &$stop, $timeout) {
                $events[] = $m->body;
                if ($m->body === 'retry') {
                    throw new \RuntimeException('retry');
                }
                self::assertNotNull($stop);
                $stop();
                EventLoop::cancel($timeout);
            });
            EventLoop::run();
            self::assertSame(['retry', 'retry', 'stop'], $events);
            self::assertSame(0, $q->size());
        } finally {
            $p->channel()->queue_delete($name.'.delay.1000');
            $p->deleteQueue($name);
            $p->close();
        }
    }
}
