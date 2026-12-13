<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Providers\HttpWebhook;
use Molecule\Providers\QueueWebhook;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class WebhookDeliveryTest extends TestCase
{
    public function test_http(): void
    {
        $this->verify('http');
    }

    public function test_queue(): void
    {
        $this->verify('queue');
    }

    private function verify(string $mode): void
    {
        $process = new Process(['node', __DIR__.'/published/hooks.mjs', $mode], null, ['LOG_LEVEL' => 'silent']);
        $ref = json_decode($process->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $stack = HandlerStack::create(new MockHandler(array_map(fn ($s) => new Response($s), [503, 429, 201, 302, 200])));
        $history = [];
        $stack->push(Middleware::history($history));
        $client = new Client(['handler' => $stack]);
        $p = $mode === 'queue' ? new QueueWebhook($ref['config'], $client) : new HttpWebhook($ref['config'], $client);
        $reg = $p->register('https://8.8.8.8/hook', ['changed'], $ref['options']);
        self::assertTrue($ref['sameList']);
        self::assertSame([$reg], $p->list());
        $id = $reg['id'];
        unset($reg['id'],$reg['createdAt']);
        self::assertSame($ref['reg'], $reg);
        self::assertSame($ref['missed'], $p->dispatch('skipped', $ref['payload']));
        [$first] = $p->dispatch('changed', $ref['payload']);
        if ($p instanceof QueueWebhook) {
            self::assertSame([], $history);
            $p->drain();
        }
        usleep(5000);
        $retry = $p->retry($first['deliveryId']);
        if ($p instanceof QueueWebhook) {
            $p->drain();
        }
        self::assertNotSame($first['deliveryId'], $retry['deliveryId']);
        foreach ([$first, $retry] as $i => $res) {
            self::assertSame($ref['results'][$i], ['status' => $res['status'], 'success' => $res['success'], 'timed' => $res['duration'] >= 0, 'match' => $res['webhookId'] === $id]);
        }
        $keys = [];
        self::assertIsArray($history);
        foreach ($history as $i => $call) {
            $req = $call['request'];
            $expected = $ref['calls'][$i];
            self::assertSame($expected['url'], (string) $req->getUri());
            self::assertSame($expected['method'], $req->getMethod());
            self::assertSame($expected['body'], (string) $req->getBody());
            self::assertSame($expected['redirect'], $call['options']['allow_redirects'] ? 'follow' : 'manual');
            foreach ($expected['headers'] as $name => $value) {
                $actual = $req->getHeaderLine($name);
                if ($name === 'x-webhook-delivery-id') {
                    self::assertNotEmpty($actual);
                    $actual = $keys[$actual] ??= count($keys);
                }
                self::assertSame($value, $actual);
            }
            self::assertSame($mode === 'http', $req->hasHeader('x-webhook-delivery-id'));
        }
        $extract = static fn ($row) => ['match' => $row['webhookId'] === $id, 'event' => $row['event'], 'payload' => $row['payload'], 'status' => $row['status'], 'success' => $row['success'], 'timed' => $row['duration'] >= 0, 'key' => isset($row['deliveryKey']) ? $keys[$row['deliveryKey']] : null, 'result' => match ($row['id']) {
            $first['deliveryId'] => 'first',$retry['deliveryId'] => 'retry',default => 'other'
        }];
        self::assertSame($ref['logs'], array_map($extract, $p->getDeliveryLog($id)));
        self::assertSame($ref['page'], array_map($extract, $p->getDeliveryLog($id, ['offset' => 1, 'limit' => 1])));
        $p->unregister($id);
        foreach ([fn () => $p->retry('gone'), fn () => $p->unregister('gone'), fn () => $p->retry($first['deliveryId'])] as $i => $callable) {
            try {
                $callable();
                self::fail('Expected an error');
            } catch (RuntimeException $e) {
                self::assertSame($ref['errors'][$i], str_replace($id, 'ID', $e->getMessage()));
            }
        }
        foreach ($ref['blocked'] as $case) {
            $key = $p->register($case['url'], ['bad'], ['retryCount' => 0])['id'];
            [$job] = $p->dispatch('bad', $ref['payload']);
            if ($p instanceof QueueWebhook) {
                $p->drain();
            }
            [$log] = $p->getDeliveryLog($key);
            self::assertSame($case['accepted'], $job['status']);
            self::assertSame(0, $log['status']);
            self::assertSame($case['status'], $log['status']);
            self::assertSame($case['success'], $log['success']);
            $p->unregister($key);
        }
        self::assertCount(count($ref['calls']), $history);
    }
}
