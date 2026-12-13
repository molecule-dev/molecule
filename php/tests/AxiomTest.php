<?php

declare(strict_types=1);

namespace Molecule\Tests;

use DateTimeImmutable;
use Illuminate\Http\Client\Factory;
use Molecule\Providers\Axiom;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class AxiomTest extends TestCase
{
    public function test_ingest(): void
    {
        $node = new Process(['node', __DIR__.'/published/axiom.mjs']);
        $c = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $http = new Factory;
        $sequence = $http->sequence();
        foreach ($c['replies'] as [$status,$body]) {
            $sequence->push($body, $status);
        }
        $http->fake(['*' => $sequence]);
        $p = new Axiom($http, 'example', 'x / y', $c['options']);
        $event = $c['event'];
        $event['timestamp'] = new DateTimeImmutable($event['timestamp']);
        $stats = [$p->stats()];
        $p->track(['name' => 'too big', 'properties' => ['text' => str_repeat('z', 2048)]]);
        $p->identify($c['user']);
        $p->track($event);
        $p->page($c['page']);
        $p->group('team', ['priority' => 1]);
        $p->group('overflow');
        $stats[] = $p->stats();
        $p->flush();
        $stats[] = $p->stats();
        $p->track($event);
        $p->flush();
        $stats[] = $p->stats();
        $p->track($event);
        $p->shutdown();
        $p->track($event);
        $stats[] = $p->stats();
        self::assertSame($c['stats'], $stats);
        $http->assertSentCount(count($c['requests']));
        foreach ($http->recorded() as $i => [$req]) {
            $r = $c['requests'][$i];
            self::assertSame($r['url'], $req->url());
            self::assertSame($r['method'], $req->method());
            self::assertTrue($req->hasHeader('Content-Type', $r['content']));
            self::assertTrue($req->hasHeader('Authorization', $r['auth']));
            self::assertTrue($req->hasHeader('X-Axiom-Org-Id', $r['org']));
            $lines = explode("\n", $req->body());
            self::assertCount(count($r['events']), $lines);
            foreach ($lines as $j => $line) {
                $actual = json_decode($line, true, flags: JSON_THROW_ON_ERROR);
                $expected = $r['events'][$j];
                if ($expected['kind'] !== 'track') {
                    self::assertMatchesRegularExpression('/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/D', $actual['_time']);
                    self::assertEqualsWithDelta(strtotime($expected['_time']), strtotime($actual['_time']), 10);
                    unset($actual['_time'],$expected['_time']);
                }
                self::assertEquals($expected, $actual);
            }
        }
        $disabled = new Axiom($http, '', 'disabled');
        $disabled->track($event);
        self::assertFalse($disabled->enabled);
        self::assertSame(0, $disabled->stats()['queued']);
    }
}
