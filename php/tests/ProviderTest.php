<?php

declare(strict_types=1);

namespace Molecule\Tests;

use DateTimeImmutable;
use Illuminate\Config\Repository;
use Illuminate\Foundation\Application;
use Illuminate\Http\Client\Factory;
use Illuminate\Http\Client\Request;
use Molecule\Bonds;
use Molecule\BondServiceProvider;
use Molecule\Providers\Axiom;
use Molecule\Providers\Connections;
use Molecule\Providers\Doppler;
use Molecule\Providers\Environment;
use Molecule\Providers\Mailgun;
use Molecule\Providers\MemcachedCache;
use Molecule\Providers\Mixpanel;
use Molecule\Providers\ProviderServiceProvider;
use Molecule\Providers\QueueProvider;
use Molecule\Providers\RedisCache;
use Molecule\Providers\RedisQueueProvider;
use Molecule\Providers\SendGrid;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class ProviderTest extends TestCase
{
    /** @return list<mixed> */
    private function reference(string $kind, string $prefix = ''): array
    {
        $node = new Process(['node', __DIR__.'/published/providers.mjs', $kind, $prefix], null, ['MLCL_CONTRACT_FIELD' => 'check']);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_laravel_boot_injects_both_provider_selections(): void
    {
        foreach ([
            ['cache-memcached' => ['cache', MemcachedCache::class], 'queue-memory' => ['queue', QueueProvider::class], 'secrets-env' => ['secrets', Environment::class], 'analytics-axiom' => ['analytics', Axiom::class], 'emails-mailgun' => ['email', Mailgun::class]],
            ['cache-redis' => ['cache', RedisCache::class], 'queue-redis' => ['queue', RedisQueueProvider::class], 'secrets-doppler' => ['secrets', Doppler::class], 'analytics-mixpanel' => ['analytics', Mixpanel::class], 'emails-sendgrid' => ['email', SendGrid::class]],
        ] as $selection) {
            $app = new Application(dirname(__DIR__));
            $packages = array_map(static fn (string $name) => '@molecule/api-'.$name, array_keys($selection));
            $app->instance('config', new Repository(['bonds' => $packages]));
            $app->register(BondServiceProvider::class);
            $app->register(ProviderServiceProvider::class);
            $app->boot();
            foreach ($selection as [$category,$class]) {
                $provider = $app->make(Bonds::class)->require($category);
                self::assertInstanceOf($class, $provider);
                self::assertSame($provider, $app->make('molecule.'.$category));
            }
        }
    }

    public function test_env_read_contract(): void
    {
        $env = new Environment;
        $_ENV['MLCL_CONTRACT_FIELD'] = 'check';
        try {
            self::assertSame($this->reference('env'), [$env->isAvailable(), $env->get('MLCL_CONTRACT_FIELD'), $env->get('MLCL_CONTRACT_MISSING'), $env->getMany(['MLCL_CONTRACT_FIELD'])]);
        } finally {
            unset($_ENV['MLCL_CONTRACT_FIELD']);
        }
    }

    public function test_memory_queue_redelivery_contract(): void
    {
        $provider = new QueueProvider;
        $queue = $provider->queue('contracts');
        $sent = $queue->send(['id' => 'job', 'body' => ['ok' => true], 'attributes' => ['attempt' => 1]]);
        [$item] = $queue->receive();
        $result = [$sent, $item->id, $item->body, $item->attributes, $item->receiveCount, $queue->size(), $queue->receive()];
        $item->nack();
        [$next] = $queue->receive();
        $item->ack();
        $result[] = $next->receiveCount;
        $result[] = $queue->size();
        $next->ack();
        $result[] = $queue->size();
        $result[] = $provider->listQueues();
        self::assertSame($this->reference('memory'), $result);
    }

    public function test_redis_queue_peek_and_ack(): void
    {
        if (! getenv('REDIS_URL')) {
            self::markTestSkipped('Set REDIS_URL for the live queue contract.');
        }
        $provider = new RedisQueueProvider(Connections::redis(...));
        $queue = $provider->queue('php-'.bin2hex(random_bytes(12)));
        try {
            $message = ['id' => 'test', 'body' => ['text' => 'payload'], 'attributes' => ['ok' => true]];
            self::assertSame(['test', 'test'], $queue->sendBatch([$message, $message]));
            self::assertSame(1, $queue->size());
            [$item] = $queue->receive();
            self::assertSame($message['body'], $item->body);
            self::assertSame($message['attributes'], $item->attributes);
            $item->nack();
            self::assertSame($item->id, $queue->receive()[0]->id);
            $item->ack();
            self::assertSame([], $queue->receive());
            self::assertSame(0, $queue->size());
        } finally {
            $queue->purge();
            $provider->close();
        }
    }

    public function test_cache_tag_and_bulk_contract(): void
    {
        if (! getenv('REDIS_URL') || ! getenv('MEMCACHED_SERVERS')) {
            self::markTestSkipped('Set REDIS_URL and MEMCACHED_SERVERS for the live cache contracts.');
        }
        foreach (['redis' => Connections::redis(...), 'memcached' => Connections::memcached(...)] as $kind => $connect) {
            $prefix = 'php-'.bin2hex(random_bytes(12)).':';
            $expected = $this->reference($kind, $prefix);
            $cache = $kind === 'redis' ? new RedisCache($connect, $prefix) : new MemcachedCache($connect, $prefix);
            try {
                $cache->setMany([['a', ['n' => 1]], ['b', false]], ['ttl' => 60, 'tags' => ['t']]);
                $first = $cache->getMany(['missing', 'a', 'b']);
                $cache->set('a', ['n' => 1], ['ttl' => 60, 'tags' => ['other']]);
                $cache->invalidateTag('t');
                $second = [$cache->has('a'), $cache->has('b'), $cache->get('a')];
                $cache->invalidateTag('other');
                self::assertSame($expected, [$first, $second, $cache->has('a'), $cache->getOrSet('a', static fn () => 42), $cache->getOrSet('a', static fn () => 99), $cache->deleteMany(['a', 'b'])]);
                $cache->set('clear', 1, ['ttl' => 60]);
                $cache->clear();
                self::assertFalse($cache->has('clear'));
            } finally {
                $cache->close();
            }
        }
    }

    public function test_doppler_denial_never_serves_cached_secrets(): void
    {
        $http = new Factory;
        $http->fakeSequence()->push(['TEST' => 'first'])->pushStatus(403)->pushStatus(500);
        $provider = new Doppler($http, 'example', true);
        self::assertSame(['TEST' => 'first', 'MISSING' => null], $provider->getMany(['TEST', 'MISSING']));
        self::assertSame('first', $provider->get('TEST'));
        self::assertFalse($provider->isAvailable());
        $this->expectException(RuntimeException::class);
        $provider->get('TEST');
    }

    public function test_mail_adapters_normalize_responses_and_validate_headers(): void
    {
        $http = new Factory;
        $http->fake([
            'api.sendgrid.com/*' => Factory::response('', 202, ['x-message-id' => 'sent']),
            'api.mailgun.net/*' => Factory::response(['id' => 'mg', 'message' => 'queued']),
        ]);
        $message = ['to' => ['name' => 'Recipient', 'address' => 'recipient@example.test'], 'from' => 'sender@example.test', 'cc' => 'cc@example.test', 'subject' => 'Test', 'text' => 'Hello'];
        $sg = new SendGrid($http, 'example');
        $mg = new Mailgun($http, 'example', 'sandbox.mailgun.org');
        self::assertSame(['accepted' => ['recipient@example.test'], 'rejected' => [], 'response' => '202', 'messageId' => 'sent'], $sg->sendMail($message));
        self::assertSame(['accepted' => ['recipient@example.test', 'cc@example.test'], 'rejected' => [], 'messageId' => 'mg', 'response' => 'queued'], $mg->sendMail($message));
        $http->assertSent(static fn (Request $request) => str_contains($request->body(), 'o:testmode'));
        $this->expectException(\InvalidArgumentException::class);
        $sg->sendMail(['subject' => "unsafe\r\nheader"] + $message);
    }

    public function test_analytics_event_payloads(): void
    {
        $http = new Factory;
        $http->fake();
        $event = ['name' => 'order', 'userId' => 'customer', 'timestamp' => new DateTimeImmutable('2026-01-01T00:00:00Z'), 'properties' => ['items' => 3]];
        $axiom = new Axiom($http, 'example', 'test');
        $axiom->track($event);
        $http->assertNothingSent();
        $axiom->flush();
        $http->assertSent(static fn (Request $request) => $request->url() === 'https://api.axiom.co/v1/datasets/test/ingest' && $request->hasHeader('Content-Type', 'application/x-ndjson') && json_decode($request->body(), true, flags: JSON_THROW_ON_ERROR)['event'] === 'order' && json_decode($request->body(), true, flags: JSON_THROW_ON_ERROR)['_time'] === '2026-01-01T00:00:00.000Z');
        $mixpanel = new Mixpanel($http, 'example');
        $mixpanel->track($event);
        $http->assertSent(static fn (Request $request) => $request->url() === 'https://api.mixpanel.com/track' && json_decode($request->body(), true, flags: JSON_THROW_ON_ERROR)[0]['properties']['distinct_id'] === 'customer' && json_decode($request->body(), true, flags: JSON_THROW_ON_ERROR)[0]['properties']['items'] === 3);
    }
}
