<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Aws\Sqs\SqsClient;
use Molecule\Core\QueueHandle;
use Ramsey\Uuid\Uuid;
use Revolt\EventLoop;

final class SqsQueue implements QueueHandle
{
    /** @var array<string,bool> */
    private array $listeners = [];

    public function __construct(public readonly string $name, private readonly SqsProvider $owner, private readonly SqsClient $client) {}

    private function url(): string
    {
        return $this->owner->url($this->name);
    }

    /** @param array<string,mixed> $message
     * @return array<string,mixed> */
    private function entry(array $message, string $id): array
    {
        $input = ['MessageBody' => json_encode($message['body'], JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_LINE_TERMINATORS)];
        foreach ($message['attributes'] ?? [] as $key => $value) {
            $input['MessageAttributes'][$key] = ['DataType' => is_float($value) || is_int($value) ? 'Number' : 'String', 'StringValue' => is_bool($value) ? ($value ? 'true' : 'false') : (string) $value];
        }
        if (isset($message['delaySeconds'])) {
            $input['DelaySeconds'] = $message['delaySeconds'];
        }
        if (isset($message['groupId'])) {
            $input['MessageGroupId'] = $message['groupId'];
        }
        if (isset($message['deduplicationId']) || str_ends_with($this->url(), '.fifo')) {
            $input['MessageDeduplicationId'] = $message['deduplicationId'] ?? $id;
        }

        return $input;
    }

    public function send(array $message): string
    {
        $id = $message['id'] ?? Uuid::uuid4()->toString();
        $result = $this->client->sendMessage(['QueueUrl' => $this->url()] + $this->entry($message, $id));

        return $result['MessageId'] ?? $id;
    }

    /** @param list<array<string,mixed>> $messages
     * @return list<string> */
    public function sendBatch(array $messages): array
    {
        $ids = [];
        $url = $this->url();
        foreach (array_chunk($messages, 10, true) as $chunk) {
            $entries = [];
            foreach ($chunk as $i => $m) {
                $entries[] = ['Id' => (string) $i] + $this->entry($m, $m['id'] ?? Uuid::uuid4()->toString());
            }
            $result = $this->client->sendMessageBatch(['QueueUrl' => $url, 'Entries' => $entries]);
            foreach ($result['Successful'] ?? [] as $row) {
                $ids[] = $row['MessageId'] ?? $row['Id'] ?? '';
            }
        }

        return $ids;
    }

    public function size(): int
    {
        $result = $this->client->getQueueAttributes(['QueueUrl' => $this->url(), 'AttributeNames' => ['ApproximateNumberOfMessages']]);

        return (int) ($result['Attributes']['ApproximateNumberOfMessages'] ?? 0);
    }

    public function purge(): void
    {
        $this->client->purgeQueue(['QueueUrl' => $this->url()]);
    }

    /** @return list<ReceivedMessage> */
    public function receive(array $options = []): array
    {
        $url = $this->url();
        $max = min(10, $options['maxMessages'] ?? 10);
        if ($max <= 0) {
            return [];
        }
        $input = ['QueueUrl' => $url, 'MaxNumberOfMessages' => $max];
        if (isset($options['visibilityTimeout'])) {
            $input['VisibilityTimeout'] = $options['visibilityTimeout'];
        }
        $input += ['WaitTimeSeconds' => $options['waitTimeSeconds'] ?? 0, 'MessageAttributeNames' => ['All'], 'MessageSystemAttributeNames' => ['All']];
        $result = $this->client->receiveMessage($input);
        $rows = [];
        foreach ($result['Messages'] ?? [] as $raw) {
            $rows[] = $this->createReceivedMessage($raw);
        }

        return $rows;
    }

    /** @param array<string,mixed> $raw */
    public function createReceivedMessage(array $raw): ReceivedMessage
    {
        $url = $this->url();
        try {
            $body = json_decode($raw['Body'] ?? '{}', flags: JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            $body = $raw['Body'];
        }
        $fields = isset($raw['MessageAttributes']) ? array_map(static fn ($item) => $item['StringValue'] ?? '', $raw['MessageAttributes']) : null;
        $time = $raw['Attributes']['SentTimestamp'] ?? null;
        $receipt = $raw['ReceiptHandle'] ?? '';
        $settled = false;

        return new ReceivedMessage($raw['MessageId'] ?? '', $body, $receipt, $fields, (int) ($raw['Attributes']['ApproximateReceiveCount'] ?? 1), $time === null ? null : \DateTimeImmutable::createFromTimestamp((int) $time / 1000), function (bool $ack, bool $requeue = true) use (&$settled, $url, $receipt): void {
            if ($settled) {
                return;
            }
            $params = ['QueueUrl' => $url, 'ReceiptHandle' => $receipt];
            if ($ack) {
                $this->client->deleteMessage($params);
            } else {
                $this->client->changeMessageVisibility($params + ['VisibilityTimeout' => 0]);
            }
            $settled = true;
        });
    }

    public function subscribe(callable $handler, array $options = []): callable
    {
        $retry = 0;
        $id = EventLoop::repeat(0.02, function (string $id) use ($handler, $options, &$retry): void {
            if (time() < $retry) {
                return;
            }
            try {
                foreach ($this->receive($options + ['waitTimeSeconds' => 20]) as $message) {
                    if (! isset($this->listeners[$id])) {
                        break;
                    }
                    try {
                        $handler($message);
                        $message->ack();
                    } catch (\Throwable $e) {
                        error_log('SQS handler failed: '.$e::class);
                    }
                }
            } catch (\Throwable $e) {
                $retry = time() + 5;
                error_log('SQS receive failed: '.$e::class);
            }
        });
        $this->listeners[$id] = true;

        return function () use ($id): void {
            EventLoop::cancel($id);
            unset($this->listeners[$id]);
        };
    }

    public function stop(): void
    {
        foreach ($this->listeners as $id => $_) {
            EventLoop::cancel($id);
        }
        $this->listeners = [];
    }
}
