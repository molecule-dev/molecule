<?php

declare(strict_types=1);

namespace Molecule\Providers;

use PhpAmqpLib\Channel\AMQPChannel;
use PhpAmqpLib\Connection\AMQPStreamConnection;
use PhpAmqpLib\Wire\AMQPTable;
use RuntimeException;

final class RabbitProvider
{
    private ?AMQPStreamConnection $connection = null;

    private ?AMQPChannel $channel = null;

    /** @var array<string,RabbitQueue> */
    private array $queues = [];

    /** @var array<string,array<string,mixed>> */
    private array $settings = [];

    public function __construct(#[\SensitiveParameter] private readonly ?string $url = null, private readonly ?int $prefetch = null) {}

    public function channel(): AMQPChannel
    {
        if ($this->channel?->is_open() && $this->connection?->isConnected()) {
            return $this->channel;
        }
        $url = $this->url ?? env('RABBITMQ_URL');
        $cfg = $url ? parse_url($url) : [];
        if ($cfg === false || ! in_array($cfg['scheme'] ?? 'amqp', ['amqp', 'amqps'], true)) {
            throw new RuntimeException('Invalid RabbitMQ URL.');
        }
        $host = $cfg['host'] ?? env('RABBITMQ_HOST', 'localhost');
        $tls = ($cfg['scheme'] ?? 'amqp') === 'amqps';
        $path = substr($cfg['path'] ?? '', 1);
        $vhost = $path !== '' ? rawurldecode($path) : env('RABBITMQ_VHOST', '/');
        $ctx = $tls ? stream_context_create(['ssl' => ['crypto_method' => STREAM_CRYPTO_METHOD_TLS_CLIENT, 'verify_peer' => true, 'verify_peer_name' => true, 'peer_name' => $host]]) : null;
        $this->connection = new AMQPStreamConnection($host, $cfg['port'] ?? (int) env('RABBITMQ_PORT', $tls ? 5671 : 5672), isset($cfg['user']) ? rawurldecode($cfg['user']) : env('RABBITMQ_USER', 'guest'), isset($cfg['pass']) ? rawurldecode($cfg['pass']) : env('RABBITMQ_PASSWORD', 'guest'), $vhost, context: $ctx);
        $this->channel = $this->connection->channel();
        $this->channel->confirm_select();
        $this->channel->set_nack_handler(static function (): void {
            throw new RuntimeException('RabbitMQ rejected a published message.');
        });
        if ($this->prefetch) {
            $this->channel->basic_qos(0, $this->prefetch, false);
        }

        return $this->channel;
    }

    public function declare(string $name): int
    {
        $result = $this->channel()->queue_declare($name, false, true, false, false, false, new AMQPTable($this->settings[$name] ?? []));
        if (! $result) {
            throw new RuntimeException('RabbitMQ did not confirm queue declaration.');
        }

        return (int) $result[1];
    }

    public function queue(string $name): RabbitQueue
    {
        return $this->queues[$name] ??= new RabbitQueue($this, $name);
    }

    /** @return list<string> */
    public function listQueues(): array
    {
        return array_map('strval', array_keys($this->queues));
    }

    /** @param array{messageRetentionSeconds?:int,maxMessageSize?:int,deadLetterQueue?:array{name:string}} $options */
    public function createQueue(string $name, array $options = []): RabbitQueue
    {
        $args = [];
        if (! empty($options['messageRetentionSeconds'])) {
            $args['x-message-ttl'] = $options['messageRetentionSeconds'] * 1000;
        }
        if (! empty($options['maxMessageSize'])) {
            $args['x-max-length-bytes'] = $options['maxMessageSize'];
        }
        if (isset($options['deadLetterQueue'])) {
            $args['x-dead-letter-exchange'] = '';
            $args['x-dead-letter-routing-key'] = $options['deadLetterQueue']['name'];
        }
        $this->settings[$name] = $args;
        $this->declare($name);

        return $this->queue($name);
    }

    public function deleteQueue(string $name): void
    {
        $this->declare($name);
        if (isset($this->queues[$name])) {
            $this->queues[$name]->stop();
        }
        $this->channel()->queue_delete($name);
        unset($this->queues[$name],$this->settings[$name]);
    }

    public function close(): void
    {
        foreach ($this->queues as $q) {
            $q->stop();
        }
        $this->queues = $this->settings = [];
        $this->channel?->close();
        $this->channel = null;
        $this->connection?->close();
        $this->connection = null;
    }
}
