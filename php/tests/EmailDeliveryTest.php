<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Client\Factory;
use Molecule\Providers\Mailgun;
use Molecule\Providers\SendGrid;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class EmailDeliveryTest extends TestCase
{
    public function test_mailgun(): void
    {
        $this->compare('mailgun');
    }

    public function test_sendgrid(): void
    {
        $this->compare('sendgrid');
    }

    private function compare(string $kind): void
    {
        $node = new Process(['node', __DIR__.'/published/email.mjs', $kind]);
        self::assertSame(0, $node->run(), 'The published mail provider failed its loopback fixture.');
        $case = json_decode($node->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(1, $case['requests']);
        $ref = $case['requests'][0];
        $http = new Factory;
        $http->preventStrayRequests();
        $http->fake([
            'api.sendgrid.com/*' => Factory::response('', 202, ['x-message-id' => 'example-id']),
            'api.mailgun.net/*' => Factory::response(['id' => 'mail-id', 'message' => 'queued']),
        ]);
        $sg = $kind === 'sendgrid';
        $p = $sg ? new SendGrid($http, 'example', true, 'https://api.sendgrid.com') : new Mailgun($http, 'example', 'example.test', true, 'https://api.mailgun.net');
        $message = $case['message'];
        self::assertEquals($case['result'], $p->sendMail($message));
        foreach ($case['failures'] as $failure) {
            try {
                $p->sendMail($failure['changes'] + $message);
                self::fail('Invalid mail was accepted.');
            } catch (\InvalidArgumentException $e) {
                self::assertSame($failure['error'], $e->getMessage());
            }
        }
        $http->assertSentCount(1);
        $req = $http->recorded()[0][0];
        self::assertSame($ref['method'], $req->method());
        self::assertSame($ref['path'], parse_url($req->url(), PHP_URL_PATH));
        if ($sg) {
            self::assertTrue($req->hasHeader('Authorization', 'Bearer example'));
            self::assertEquals($ref['data'], json_decode($req->body(), true, flags: JSON_THROW_ON_ERROR));

            return;
        }
        $parts = [];
        $lines = explode("\r\n", $req->body());
        if ($lines[0] === '') {
            self::fail('Missing multipart boundary.');
        }
        foreach (explode($lines[0], $req->body()) as $part) {
            if (! str_contains($part, "\r\n\r\n")) {
                continue;
            }
            [$headers,$body] = explode("\r\n\r\n", $part, 2);
            self::assertSame(1, preg_match('/name="([^"]+)"/', $headers, $m));
            if (! isset($m[1])) {
                self::fail('Missing field name.');
            }
            $value = substr($body, 0, -2);
            $parts[$m[1]][] = preg_match('/filename="([^"]+)"/', $headers, $file) ? ['name' => $file[1], 'content' => $value] : $value;
        }
        self::assertEquals($ref['data'], $parts);
    }
}
