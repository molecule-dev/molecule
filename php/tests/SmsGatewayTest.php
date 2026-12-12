<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Core\Sms;
use Molecule\Providers\Twilio;
use Molecule\Providers\Vonage;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class SmsGatewayTest extends TestCase
{
    public function test_twilio(): void
    {
        $this->compare('twilio');
    }

    public function test_vonage(): void
    {
        $this->compare('vonage');
    }

    private function compare(string $name): void
    {
        $node = new Process(['node', __DIR__.'/published/sms.mjs'], null, ['LOG_LEVEL' => 'silent', 'TWILIO_ACCOUNT_SID' => false, 'TWILIO_AUTH_TOKEN' => false, 'VONAGE_API_KEY' => false, 'VONAGE_API_SECRET' => false]);
        $cases = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$name];
        self::assertCount(17, $cases);
        $sms = new Sms(new Bonds);
        foreach ($cases as $case) {
            $history = [];
            $mock = new MockHandler;
            foreach ($case['requests'] as $req) {
                $mock->append(new Response(200, [], json_encode($req['fixture'], JSON_THROW_ON_ERROR)));
            }
            $stack = HandlerStack::create($mock);
            $stack->push(Middleware::history($history));
            $client = new Client(['handler' => $stack]);
            $sms->setProvider($name === 'twilio' ? new Twilio($case['config'], $client) : new Vonage($case['config'], $client));
            $method = $case['method'];
            try {
                $result = $sms->$method(...$case['args']);
                self::assertArrayHasKey('result', $case);
                self::assertSame($case['result'], $result);
            } catch (RuntimeException $error) {
                self::assertArrayHasKey('error', $case);
                self::assertSame($case['error'], $error->getMessage());
            }
            self::assertIsArray($history);
            self::assertCount(count($case['requests']), $history);
            foreach ($case['requests'] as $i => $req) {
                $sent = $history[$i]['request'];
                self::assertSame($req['url'], (string) $sent->getUri());
                self::assertSame($req['method'], $sent->getMethod());
                self::assertSame($req['authorization'], $sent->getHeaderLine('authorization'));
                self::assertFalse($history[$i]['options']['allow_redirects']);
                if ($req['method'] === 'GET') {
                    self::assertSame('', (string) $sent->getBody());

                    continue;
                }
                if ($name === 'twilio') {
                    parse_str((string) $sent->getBody(), $body);
                } else {
                    $body = json_decode((string) $sent->getBody(), true, flags: JSON_THROW_ON_ERROR);
                }
                $want = $req['body'];
                ksort($body);
                ksort($want);
                self::assertSame($want, $body);
            }
        }
    }
}
