<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use Illuminate\Support\Str;
use Molecule\Core\QueueHandle;
use PhpAmqpLib\Exception\AMQPExceptionInterface;
use PhpAmqpLib\Message\AMQPMessage;
use PhpAmqpLib\Wire\AMQPTable;
use Revolt\EventLoop;
use Throwable;

final class RabbitQueue implements QueueHandle
{
    /** @var array<string,true> */
    private array $watchers = [];

    public function __construct(private readonly RabbitProvider $owner, public readonly string $name) {}

    public function send(array $message): string
    {
        $id = $message['id'] ?? (string) Str::uuid();
        $properties = ['message_id' => $id, 'delivery_mode' => AMQPMessage::DELIVERY_MODE_PERSISTENT];
        if (isset($message['attributes'])) {
            $properties['application_headers'] = new AMQPTable($message['attributes']);
        }
        $payload = new AMQPMessage(json_encode($message['body'], JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), $properties);
        $this->owner->declare($this->name);
        $ch = $this->owner->channel();
        $target = $this->name;
        if (($message['delaySeconds'] ?? 0) > 0) {
            $ms = (int) round($message['delaySeconds'] * 1000);
            $target .= '.delay.'.$ms;
            $ch->queue_declare($target, false, true, false, false, false, new AMQPTable(['x-message-ttl' => $ms, 'x-dead-letter-exchange' => '', 'x-dead-letter-routing-key' => $this->name]));
        }
        $ch->basic_publish($payload, '', $target);
        $ch->wait_for_pending_acks(5);

        return $id;
    }

    /** @param list<array{body:mixed,id?:string,delaySeconds?:int,attributes?:array<string,mixed>}> $messages
     * @return list<string> */
    public function sendBatch(array $messages): array
    {
        return array_map($this->send(...), $messages);
    }

    private static function wrap(AMQPMessage $message): ReceivedMessage
    {
        $raw = $message->getBody();
        $body = json_validate($raw) ? json_decode($raw, true, flags: JSON_THROW_ON_ERROR) : $raw;
        $handle = (string) $message->getDeliveryTag();
        $attrs = $message->has('application_headers') ? $message->get('application_headers')->getNativeData() : null;
        $sent = $message->has('timestamp') ? DateTimeImmutable::createFromTimestamp($message->get('timestamp')) : null;
        $settled = false;

        return new ReceivedMessage($message->has('message_id') ? $message->get('message_id') : $handle, $body, $handle, $attrs, $attrs['x-death'][0]['count'] ?? 1, $sent, static function (bool $ack, bool $requeue = true) use (&$settled, $message): void {
            if ($settled) {
                return;
            }
            $settled = true;
            if ($ack) {
                $message->ack();
            } else {
                $message->nack($requeue);
            }
        });
    }

    /** @phpstan-impure
     * @return list<ReceivedMessage> */
    public function receive(array $options = []): array
    {
        $this->owner->declare($this->name);
        $out = [];
        for ($i = 0; $i < ($options['maxMessages'] ?? 10); $i++) {
            $message = $this->owner->channel()->basic_get($this->name);
            if (! $message) {
                break;
            }
            $out[] = self::wrap($message);
        }

        return $out;
    }

    public function subscribe(callable $handler, array $options = []): callable
    {
        $retryAt = 0;
        $delay = 1;
        $watcher = EventLoop::repeat(0.02, function (string $watcher) use ($handler, $options, &$retryAt, &$delay): void {
            if (microtime(true) < $retryAt) {
                return;
            }
            try {
                $this->owner->declare($this->name);
                $ch = $this->owner->channel();
                $delay = 1;
                for ($i = 0; $i < ($options['maxMessages'] ?? 1) && isset($this->watchers[$watcher]); $i++) {
                    $raw = $ch->basic_get($this->name);
                    if (! $raw) {
                        break;
                    }
                    $message = self::wrap($raw);
                    try {
                        $handler($message);
                    } catch (Throwable) {
                        $message->nack(! $raw->isRedelivered());

                        continue;
                    }
                    $message->ack();
                }
            } catch (AMQPExceptionInterface) {
                $retryAt = microtime(true) + $delay;
                $delay = min(30, $delay * 2);
            }
        });
        $this->watchers[$watcher] = true;

        return function () use ($watcher): void {
            EventLoop::cancel($watcher);
            unset($this->watchers[$watcher]);
        };
    }

    public function stop(): void
    {
        foreach (array_keys($this->watchers) as $watcher) {
            EventLoop::cancel($watcher);
        }$this->watchers = [];
    }

    /** @phpstan-impure */
    public function size(): int
    {
        return $this->owner->declare($this->name);
    }

    public function purge(): void
    {
        $this->owner->declare($this->name);
        $this->owner->channel()->queue_purge($this->name);
    }
}
