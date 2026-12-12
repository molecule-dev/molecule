<?php

declare(strict_types=1);

namespace Molecule\Tests;

use LogicException;
use Molecule\Bonds;
use Molecule\Core\Channel;
use Molecule\Core\Notifications;
use Molecule\Core\Wearable;
use Molecule\Providers\ConsoleLogger;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class NamedTest extends TestCase
{
    private function error(callable $fn): string
    {
        try {
            $fn();
        } catch (LogicException $e) {
            return $e->getMessage();
        }
        self::fail('Expected missing provider');
    }

    public function test_named_providers(): void
    {
        $registry = new Bonds;
        $logs = [];
        $registry->bond('logger', new ConsoleLogger(static function (string $level, array $args) use (&$logs): void {
            $logs[] = [$level, $args[0]];
        }));
        $channel = new Channel($registry);
        $wearable = new Wearable($registry);
        $notifications = new Notifications($registry);
        $c = [$channel->hasProvider(), $channel->getProvider(), $this->error($channel->requireProvider(...)), $this->error(fn () => $channel->requireProviderByName('sms'))];
        $w = [$wearable->hasProvider('fit'), $wearable->getOptionalProvider('fit'), $this->error(fn () => $wearable->getProvider('fit'))];
        foreach (['a', 'b', 'a'] as $id) {
            $provider = (object) ['id' => $id, 'version' => count($c)];
            $channel->setProvider($id, $provider);
            $wearable->setProvider($id, $provider);
            $entries = $channel->getAllProviders();
            array_push($c, $channel->hasProvider($id), $channel->getProvider(), $channel->requireProviderByName($id), array_map(null, array_keys($entries), array_values($entries)));
            array_push($w, $wearable->hasProvider($id), $wearable->getProvider($id), $wearable->listProviders());
        }
        $channel->setProvider((object) ['id' => 'c']);
        array_push($c, $channel->requireProvider(), $channel->getProviderByName('a'));
        $registry->validateBonds();
        $n = [$notifications->hasProvider(), $notifications->getProvider('ok'), $notifications->notifyAll([])];
        foreach (['ok', 'bad', 'throw'] as $mode) {
            $notifications->setProvider($mode, new class($mode)
            {
                public function __construct(private string $mode) {}

                /** @param array<string,string> $data
                 * @return array<string,mixed> */
                public function send(array $data): array
                {
                    return match ($this->mode) {
                        'ok' => ['success' => true, 'id' => $data['title']],
                        'bad' => ['success' => false, 'error' => 'no'],
                        default => throw new LogicException('broken')
                    };
                }
            });
        }
        $data = $notifications->notifyAll(['title' => 'fixture']);
        self::assertCount(1, array_unique(array_column($data, 'sentAt')));
        foreach ($data as $i => $row) {
            self::assertMatchesRegularExpression('/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/', $row['sentAt']);
            unset($data[$i]['sentAt']);
        }
        array_push($n, $notifications->hasProvider(), array_keys($notifications->getAllProviders()), $data, $logs);
        $node = new Process(['node', __DIR__.'/published/named.mjs']);
        self::assertJsonStringEqualsJsonString($node->mustRun()->getOutput(), json_encode(compact('c', 'w', 'n'), JSON_THROW_ON_ERROR));
    }
}
