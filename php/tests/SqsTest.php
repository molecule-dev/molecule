<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Aws\CommandInterface;
use Aws\Exception\AwsException;
use Aws\MockHandler;
use Aws\Result;
use Aws\Sqs\SqsClient;
use Molecule\Providers\SqsProvider;
use PHPUnit\Framework\TestCase;
use Revolt\EventLoop;
use Symfony\Component\Process\Process;

final class SqsTest extends TestCase
{
    public function test_sqs(): void
    {
        $node = new Process(['node', __DIR__.'/published/sqs.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(19, $ref['calls']);
        $handler = new MockHandler;
        $seen = [];
        foreach ($ref['calls'] as $i => $record) {
            $handler->append(static function (CommandInterface $cmd) use (&$seen, $record, $i) {
                $input = array_filter($cmd->toArray(), static fn ($k) => ! str_starts_with((string) $k, '@'), ARRAY_FILTER_USE_KEY);
                self::assertSame($record['op'], $cmd->getName());
                self::assertSame($record['input'], $input, "SQS command $i");
                $seen[] = $cmd->getName();
                // The AWS PHP SDK requires Body to calculate the transport checksum.
                // Exercise the absent-body fallback directly below, against the same npm result.
                if ($cmd->getName() === 'ReceiveMessage') {
                    $record['response']['Messages'][2]['Body'] = '{}';
                }

                return isset($record['error']) ? new AwsException('missing', $cmd, ['code' => $record['error']]) : new Result($record['response']);
            });
        }
        $client = new SqsClient(['region' => 'us-east-1', 'version' => 'latest', 'handler' => $handler, 'credentials' => false, 'retries' => 0]);
        $p = new SqsProvider($client, true);
        self::assertSame($ref['queues'], $p->listQueues());
        $q = $p->createQueue('work', $ref['options']);
        self::assertSame($q, $p->queue('work'));
        self::assertSame($ref['sent'], $q->send($ref['message']));
        self::assertSame($ref['ids'], $q->sendBatch($ref['batch']));
        self::assertSame($ref['size'], $q->size());
        self::assertSame($ref['empty'], $q->receive(['maxMessages' => 0]));
        $messages = $q->receive(['maxMessages' => 42, 'visibilityTimeout' => 8, 'waitTimeSeconds' => 2]);
        self::assertCount(3, $messages);
        foreach ($messages as $i => $message) {
            $expected = $ref['received'][$i];
            self::assertSame($expected['id'], $message->id);
            self::assertSame($expected['body'], json_decode(json_encode($message->body, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR));
            self::assertSame($expected['receiptHandle'], $message->receiptHandle);
            self::assertSame($expected['attributes'] ?? null, $message->attributes);
            self::assertSame($expected['receiveCount'], $message->receiveCount);
            self::assertSame($expected['sentTimestamp'] ?? null, $message->sentTimestamp?->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z'));
        }
        $malformed = $ref['calls'][9]['response']['Messages'][2];
        self::assertArrayNotHasKey('Body', $malformed);
        $decoded = $q->createReceivedMessage($malformed);
        self::assertSame('{}', json_encode($decoded->body, JSON_THROW_ON_ERROR));
        self::assertSame($ref['received'][2]['body'], (array) $decoded->body);
        $messages[0]->ack();
        $messages[0]->nack();
        $messages[1]->nack();
        $messages[1]->ack();
        $q->purge();
        $p->deleteQueue('work');
        $p->queue('auto')->send(['body' => 'new', 'delaySeconds' => 3]);
        $p->queue('auto')->size();
        $p->close();
        $strict = new SqsProvider($client);
        try {
            $strict->queue('absent')->size();
            self::fail('Missing queues require explicit opt in');
        } catch (AwsException $e) {
            self::assertSame('QueueDoesNotExist', $e->getAwsErrorCode());
        }
        $strict->close();
        self::assertSame(array_column($ref['calls'], 'op'), $seen);
    }

    public function test_long_poll_and_acknowledgement_retry(): void
    {
        $mock = new MockHandler;
        $mock->append(new Result(['QueueUrl' => 'https://sqs.us-east-1.amazonaws.com/000000000000/demo']));
        $mock->append(static function (CommandInterface $command): Result {
            self::assertSame('ReceiveMessage', $command->getName());
            self::assertSame(20, $command['WaitTimeSeconds']);

            return new Result(['Messages' => [['Body' => '1', 'ReceiptHandle' => 'r1'], ['Body' => '2', 'ReceiptHandle' => 'r2']]]);
        });
        $mock->append(static fn (CommandInterface $command) => new AwsException('retry', $command, ['code' => 'TestFailure']));
        $mock->append(static function (CommandInterface $command): Result {
            self::assertSame('DeleteMessage', $command->getName());
            self::assertSame('r1', $command['ReceiptHandle']);

            return new Result([]);
        });
        $provider = new SqsProvider(new SqsClient(['region' => 'us-east-1', 'version' => 'latest', 'credentials' => false, 'handler' => $mock, 'retries' => 0]));
        $seen = [];
        $error = null;
        $stop = $provider->queue('demo')->subscribe(static function ($message) use (&$seen, &$stop, &$error): void {
            $seen[] = $message->body;
            if (! is_callable($stop)) {
                throw new \LogicException('Subscription callback fired before registration');
            }
            $stop();
            try {
                $message->ack();
            } catch (AwsException $e) {
                $error = $e->getAwsErrorCode();
            }
        });
        $timeout = EventLoop::delay(3, static function () use ($stop): void {
            $stop();
            self::fail('No SQS callback');
        });
        $done = EventLoop::repeat(0.01, static function (string $id) use (&$seen, $timeout): void {
            if ($seen) {
                EventLoop::cancel($id);
                EventLoop::cancel($timeout);
            }
        });
        try {
            EventLoop::run();
        } finally {
            EventLoop::cancel($done);
            $provider->close();
        }
        self::assertSame('TestFailure', $error);
        self::assertSame([1], $seen);
        self::assertSame(0, $mock->count());
    }
}
