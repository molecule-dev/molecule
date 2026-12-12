<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Providers\PostHog;
use PHPUnit\Framework\TestCase;
use PostHog\Client;
use Symfony\Component\Process\Process;

final class PostHogTest extends TestCase
{
    public function test_posthog(): void
    {
        $process = new Process(['node', __DIR__.'/published/posthog.mjs']);
        $ref = json_decode($process->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $client = $this->createMock(Client::class);
        $calls = [];
        foreach (['identify', 'capture', 'groupIdentify', 'flush'] as $method) {
            $client->method($method)->willReturnCallback(static function ($input = null) use (&$calls, $method) {
                $calls[] = [$method, $input];

                return true;
            });
        }
        $provider = new PostHog($client, 'team');
        foreach ($ref['inputs'] as $call) {
            $method = array_shift($call);
            if (isset($call[0]['timestamp'])) {
                $call[0]['timestamp'] = new \DateTimeImmutable($call[0]['timestamp']);
            }
            $provider->$method(...$call);
        }
        self::assertSame($ref['calls'], $calls);
        $client->expects(self::once())->method('shutdown');
        $provider->shutdown();
    }
}
