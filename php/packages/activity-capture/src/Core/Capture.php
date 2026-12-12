<?php

declare(strict_types=1);

namespace Molecule\Core;

use DateTimeImmutable;
use DateTimeZone;
use Molecule\Bonds;
use Ramsey\Uuid\Uuid;
use Throwable;

abstract readonly class Capture
{
    public function __construct(protected Bonds $registry, protected ?object $real = null) {}

    protected static function time(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }

    protected static function id(): string
    {
        return 'captured-'.Uuid::uuid4()->toString();
    }

    protected function delegate(string $method, mixed ...$args): mixed
    {
        $call = [$this->real, $method];
        if (! is_callable($call)) {
            throw new \LogicException("Provider does not implement $method.");
        }

        return $call(...$args);
    }

    /** @param array<string,mixed> $payload
     * @param list<mixed> $args
     * @param callable(string):array<mixed> $simulate
     * @return array<mixed> */
    protected function sendEvent(string $type, mixed $recipient, ?string $summary, array $payload, string $method, array $args, callable $simulate): array
    {
        $id = Uuid::uuid4()->toString();
        try {
            $result = $this->real ? $this->delegate($method, ...$args) : $simulate('captured-'.$id);
            $status = $this->real ? 'sent' : 'captured';
            if ($type === 'sms' && ($result['status'] ?? null) === 'failed') {
                $status = 'failed';
            }

            return $result;
        } catch (Throwable $error) {
            $status = 'failed';
            $result = ['error' => $type === 'email' ? 'Email delivery failed' : $error->getMessage()];
            if ($type === 'email') {
                $this->failure('send', 'EmailDeliveryError');
            }
            throw $error;
        } finally {
            $event = compact('id', 'type', 'status', 'recipient', 'summary', 'payload', 'result');
            $event['timestamp'] = self::time();
            if ($summary === null) {
                unset($event['summary']);
            }
            if ($recipient === null) {
                unset($event['recipient']);
            }
            try {
                $activity = new Activity($this->registry);
                if ($type === 'email') {
                    $activity->getSink()?->record($event);
                } else {
                    $activity->record($event);
                }
            } catch (Throwable) {
                if ($type === 'email') {
                    $this->failure('record', 'ActivitySinkError');
                }
            }
        }
    }

    private function failure(string $operation, string $name): void
    {
        (new Analytics($this->registry))->trackBondFailure(['bond' => 'emails-capture', 'operation' => $operation, 'error' => ['name' => $name]]);
    }
}
