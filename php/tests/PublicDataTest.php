<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Providers\BraveWebSearch;
use Molecule\Providers\BraveWebSearchError;
use Molecule\Providers\Mapbox;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class PublicDataTest extends TestCase
{
    /** @var array<int,mixed> */
    private array $history = [];

    /** @return array{Client,array<string,mixed>} */
    private function fixture(string $name): array
    {
        $node = new Process(['node', __DIR__.'/published/public-data.mjs']);
        $data = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$name];
        $stack = HandlerStack::create(new MockHandler(array_map(fn ($r) => new Response($r[1], [], $r[0]), $data['responses'])));
        $history = [];
        $stack->push(Middleware::history($history));
        self::assertIsArray($history);
        $this->history = &$history;

        return [new Client(['handler' => $stack]), $data];
    }

    /** @param array<int,mixed> $expected */
    private function requests(array $expected): void
    {
        self::assertCount(count($expected), $this->history);
        foreach ($this->history as $i => $event) {
            $r = $event['request'];
            self::assertSame('GET', $r->getMethod());
            parse_str($r->getUri()->getQuery(), $query);
            self::assertSame($expected[$i][0], $r->getUri()->getPath());
            self::assertEquals($expected[$i][1], $query);
            self::assertSame($expected[$i][2], $r->getHeader('X-Subscription-Token')[0] ?? null);
        }
    }

    public function test_brave(): void
    {
        [$client,$case] = $this->fixture('b');
        $p = new BraveWebSearch($client, 'fixture', country: 'AT', searchLang: 'de');
        self::assertSame($case['results'], [$p->search('Wien', ['count' => 30]), $p->search('empty', ['count' => 0, 'country' => 'DE', 'searchLang' => 'en'])]);
        foreach (['bad', 'oops', '   ', str_repeat('🦉', 201)] as $i => $q) {
            try {
                $p->search($q);
                self::fail('Expected error');
            } catch (BraveWebSearchError $e) {
                self::assertSame($case['errors'][$i], [$e->getMessage(), $e->status]);
            }
        }
        $this->requests($case['requests']);
    }

    public function test_mapbox(): void
    {
        [$client,$case] = $this->fixture('m');
        $p = new Mapbox($client, 'fixture', 'de', 'AT');
        $result = [$p->geocode('Vienna'), $p->reverseGeocode(48.21, 16.37), $p->autocomplete('Wie', $case['opts'])];
        self::assertJsonStringEqualsJsonString(json_encode($case['results'], JSON_THROW_ON_ERROR), json_encode($result, JSON_THROW_ON_ERROR));
        foreach (['km', 'mi'] as $i => $unit) {
            self::assertEqualsWithDelta($case['distance'][$i], $p->distance($case['from'], $case['to'], $unit), 1e-10);
        }
        try {
            $p->geocode('bad');
            self::fail('Expected error');
        } catch (\RuntimeException $e) {
            self::assertSame($case['error'][0], $e->getMessage());
        }
        $this->requests($case['requests']);
    }
}
