<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Providers\SentryTracker;
use PHPUnit\Framework\TestCase;
use Sentry\Event;
use Sentry\Transport\Result;
use Sentry\Transport\ResultStatus;
use Sentry\Transport\TransportInterface;
use Symfony\Component\Process\Process;

final class TrackingTest extends TestCase
{
    public function test_sentry(): void
    {
        $process = new Process(['node', __DIR__.'/published/tracking.mjs'], null, ['SENTRY_DSN' => false, 'LOG_LEVEL' => 'silent']);
        $ref = json_decode($process->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $disabled = new SentryTracker('');
        self::assertSame($ref['disabled'], [$disabled->captureMessage('ignored'), $disabled->captureException(new \RuntimeException('ignored')), $disabled->flush()]);
        $transport = new class implements TransportInterface
        {
            /** @var list<Event> */
            public array $events = [];

            public ?int $timeout = null;

            public function send(Event $event): Result
            {
                $this->events[] = $event;

                return new Result(ResultStatus::success(), $event);
            }

            public function close(?int $timeout = null): Result
            {
                $this->timeout = $timeout;

                return new Result(ResultStatus::success());
            }
        };
        $tracker = new SentryTracker('https://example@example.invalid/1', 'testing', '0', $transport);
        $tracker->setUser($ref['user']);
        $ids = [$tracker->captureMessage('hello'), $tracker->captureMessage('pay', 'warning', $ref['context']), $tracker->captureException(new \RuntimeException('failed'), ['tags' => ['reason' => 'demo']])];
        $tracker->setUser(null);
        $ids[] = $tracker->captureMessage('anonymous', 'debug');
        self::assertSame($ref['flushed'], $tracker->flush(5000));
        self::assertSame(5000, $transport->timeout);
        self::assertCount(4, $transport->events);
        self::assertCount(4, array_unique($ids));
        foreach ($transport->events as $i => $event) {
            self::assertMatchesRegularExpression('/^[0-9a-f]{32}$/D', (string) $event->getId());
            self::assertSame($ids[$i], (string) $event->getId());
            $user = $event->getUser();
            $record = ['environment' => $event->getEnvironment(), 'level' => (string) $event->getLevel(), 'user' => $user ? array_filter(['id' => $user->getId(), 'email' => $user->getEmail(), 'username' => $user->getUsername(), 'ip_address' => $user->getIpAddress()]) : null, 'tags' => $event->getTags(), 'extra' => $event->getExtra(), 'message' => $event->getMessage() ?? $event->getExceptions()[0]->getValue()];
            self::assertSame($ref['events'][$i], $record);
        }
    }
}
