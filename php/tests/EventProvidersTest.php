<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Core\ErrorTracking;
use Molecule\Providers\ConsoleTracker;
use Molecule\Providers\SlackNotifications;
use Molecule\Providers\WebhookNotifications;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class EventProvidersTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(): array
    {
        return json_decode((new Process(['node', __DIR__.'/published/events.mjs']))->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    private function registry(): Bonds
    {
        $bonds = new Bonds;
        $bonds->bond('logger', new class
        {
            /** @var list<mixed> */
            public array $logs = [];

            /** @param list<mixed> $args */
            public function __call(string $level, array $args): void
            {
                [$msg,$fields] = $args;
                if (isset($fields['eventId'])) {
                    $fields['eventId'] = 'uuid';
                }
                if (($fields['error'] ?? null) instanceof \Throwable) {
                    $fields['error'] = $fields['error']->getMessage();
                }
                $this->logs[] = [$level, $msg, $fields];
            }
        });

        return $bonds;
    }

    public function test_tracking(): void
    {
        $data = $this->reference();
        $bonds = $this->registry();
        $tracking = new ErrorTracking($bonds);
        try {
            $tracking->getProvider();
            self::fail('unbonded');
        } catch (\LogicException $e) {
            self::assertSame($data['missing'], $e->getMessage());
        }
        self::assertSame($data['before'], [$tracking->hasProvider(), $tracking->getOptionalProvider(), $tracking->captureException('no'), $tracking->captureMessage('no'), $tracking->flush()]);
        $tracking->setProvider(new class
        {
            /** @param list<mixed> $args */
            public function __call(string $method, array $args): never
            {
                throw new RuntimeException('offline');
            }
        });
        $tracking->setUser(null);
        self::assertSame($data['failed'], [$tracking->captureException('ex'), $tracking->captureMessage('msg'), $tracking->flush(1), $bonds->get('logger')->logs]);
    }

    public function test_console(): void
    {
        $data = $this->reference()['console'];
        $bonds = $this->registry();
        $tracking = new ErrorTracking($bonds);
        $provider = new ConsoleTracker($bonds->getLogger());
        $tracking->setProvider($provider);
        self::assertSame($provider, $tracking->getProvider());
        $tracking->setUser(['id' => 'session']);
        $ids = [];
        foreach (['debug', 'info', 'warning', 'error', 'fatal'] as $level) {
            $ids[] = $tracking->captureMessage('hello', $level, $level === 'error' ? $data['context'] : []);
        }
        $ids[] = $tracking->captureException('bad', $data['context']);
        $tracking->setUser(null);
        $ids[] = $tracking->captureMessage('anonymous');
        self::assertSame(count($data['ids']), count(array_unique($ids)));
        foreach ([...$ids, ...$data['ids']] as $id) {
            self::assertMatchesRegularExpression('/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/D', $id);
        }
        self::assertSame($data['logs'], $bonds->get('logger')->logs);
        self::assertSame($data['flushed'], $tracking->flush(1));
    }

    public function test_slack(): void
    {
        $this->compare('slack');
    }

    public function test_webhook(): void
    {
        $this->compare('webhook');
    }

    private function compare(string $kind): void
    {
        foreach ($this->reference()[$kind] as $case) {
            $status = $case['status'];
            $mock = new MockHandler([$status < 0 ? new RuntimeException('offline') : new Response($status ?: 200)]);
            $client = new Client(['handler' => $mock]);
            $provider = $kind === 'slack' ? new SlackNotifications($case['url'], client: $client) : new WebhookNotifications($case['url'], $status === 204 ? '' : 'fixture', client: $client, clock: static fn () => new \DateTimeImmutable($case['now']));
            self::assertSame($case['name'], $provider->name);
            self::assertSame($case['result'], $provider->send($case['input']));
            $req = $mock->getLastRequest();
            if (! isset($case['request'])) {
                self::assertNull($req);

                continue;
            }
            self::assertNotNull($req);
            $expected = $case['request'];
            self::assertSame($expected['url'], (string) $req->getUri());
            self::assertSame($expected['method'], $req->getMethod());
            self::assertSame($expected['body'], (string) $req->getBody());
            self::assertSame($expected['headers']['Content-Type'], $req->getHeaderLine('Content-Type'));
            self::assertSame($expected['headers']['X-Signature-256'] ?? '', $req->getHeaderLine('X-Signature-256'));
            self::assertEquals(10, $mock->getLastOptions()['timeout']);
        }
    }
}
