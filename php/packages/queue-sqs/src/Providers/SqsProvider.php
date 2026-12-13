<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Aws\Exception\AwsException;
use Aws\Sqs\SqsClient;

final class SqsProvider
{
    /** @var array<string,SqsQueue> */
    private array $queues = [];

    /** @var array<string,string> */
    private array $urls = [];

    public function __construct(private readonly SqsClient $client, private readonly bool $autoCreateQueues = false) {}

    public static function fromEnvironment(): self
    {
        $config = ['version' => 'latest', 'region' => env('AWS_REGION', 'us-east-1')];
        if ($endpoint = env('SQS_ENDPOINT')) {
            $config['endpoint'] = $endpoint;
        }

        return new self(new SqsClient($config));
    }

    public function url(string $name): string
    {
        if (isset($this->urls[$name])) {
            return $this->urls[$name];
        }
        try {
            $response = $this->client->getQueueUrl(['QueueName' => $name]);
        } catch (AwsException $e) {
            if (! $this->autoCreateQueues || ! in_array($e->getAwsErrorCode(), ['QueueDoesNotExist', 'AWS.SimpleQueueService.NonExistentQueue'], true)) {
                throw $e;
            }
            $response = $this->client->createQueue(['QueueName' => $name]);
        }

        return $this->urls[$name] = $response['QueueUrl'];
    }

    public function queue(string $name): SqsQueue
    {
        return $this->queues[$name] ??= new SqsQueue($name, $this, $this->client);
    }

    /** @return list<string> */
    public function listQueues(): array
    {
        $urls = $this->client->listQueues([])['QueueUrls'] ?? [];

        return array_values(array_map(static fn (string $url) => basename($url), $urls));
    }

    /** @param array<string,mixed> $options */
    public function createQueue(string $name, array $options = []): SqsQueue
    {
        $attributes = [];
        if (isset($options['visibilityTimeout'])) {
            $attributes['VisibilityTimeout'] = (string) (int) $options['visibilityTimeout'];
        }
        foreach (['messageRetentionSeconds' => 'MessageRetentionPeriod', 'maxMessageSize' => 'MaximumMessageSize'] as $key => $field) {
            if (! empty($options[$key])) {
                $attributes[$field] = (string) $options[$key];
            }
        }
        if (isset($options['deadLetterQueue'])) {
            $dead = $options['deadLetterQueue'];
            $result = $this->client->getQueueAttributes(['QueueUrl' => $this->url($dead['name']), 'AttributeNames' => ['QueueArn']]);
            $attributes['RedrivePolicy'] = json_encode(['deadLetterTargetArn' => $result['Attributes']['QueueArn'], 'maxReceiveCount' => $dead['maxReceiveCount']], JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES);
        }
        $queueName = $name;
        if (! empty($options['fifo']) || str_ends_with($name, '.fifo')) {
            $attributes['FifoQueue'] = 'true';
            if (! str_ends_with($name, '.fifo')) {
                $queueName .= '.fifo';
            }
        }
        $input = ['QueueName' => $queueName];
        if ($attributes) {
            $input['Attributes'] = $attributes;
        }
        $this->urls[$name] = $this->client->createQueue($input)['QueueUrl'];

        return $this->queue($name);
    }

    public function deleteQueue(string $name): void
    {
        $this->client->deleteQueue(['QueueUrl' => $this->url($name)]);
        if (isset($this->queues[$name])) {
            $this->queues[$name]->stop();
        }
        unset($this->queues[$name],$this->urls[$name]);
    }

    public function close(): void
    {
        foreach ($this->queues as $q) {
            $q->stop();
        }
        $this->queues = $this->urls = [];
    }
}
