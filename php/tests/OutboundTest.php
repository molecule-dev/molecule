<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Client\Factory;
use Molecule\Providers\ResendMail;
use Molecule\Providers\Sendmail;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class OutboundTest extends TestCase
{
    /** @return list<array<string,mixed>> */
    private function cases(string $name): array
    {
        $node = new Process(['node', __DIR__.'/published/outbound.mjs'], null, ['LOG_LEVEL' => 'silent']);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$name];
    }

    public function test_resend(): void
    {
        $cases = $this->cases('resend');
        self::assertCount(9, $cases);
        foreach ($cases as $case) {
            $http = new Factory;
            $http->preventStrayRequests()->fake(['https://mail.example.test/emails' => Factory::response($case['body'], $case['status'])]);
            $api = new ResendMail($http, $case['kind'] === 'noKey' ? '' : 'fixture', $case['kind'] === 'noFrom' ? '' : 'no-reply@example.test', 'https://mail.example.test///');
            try {
                $actual = $api->sendMail($case['message']);
                self::assertSame($case['result'], $actual);
            } catch (\RuntimeException $error) {
                self::assertSame($case['error'] ?? null, $error->getMessage());
            }
            $requests = $http->recorded();
            if (! isset($case['request'])) {
                self::assertCount(0, $requests);

                continue;
            }
            self::assertCount(1, $requests);
            $request = $requests[0][0];
            self::assertSame('POST', $request->method());
            self::assertTrue($request->hasHeader('Authorization', 'Bearer fixture'));
            self::assertSame($case['request'], ['url' => $request->url(), 'body' => $request->data()]);
        }
    }

    public function test_sendmail(): void
    {
        $cases = $this->cases('sendmail');
        self::assertCount(4, $cases);
        $dir = sys_get_temp_dir().'/php-sendmail-'.bin2hex(random_bytes(10));
        mkdir($dir, 0700);
        $path = $dir.'/capture';
        try {
            foreach ($cases as $case) {
                if ($case['kind'] === 'missing') {
                    unlink($path);
                } else {
                    file_put_contents($path, "#!/bin/sh\n".'printf "%s\n" "$@" > "$0.args"'."\n".'cat > "$0.mime"'."\nexit ".($case['kind'] === 'exit' ? 12 : 0)."\n");
                    chmod($path, 0700);
                }
                clearstatcache(true, $path);
                $api = new Sendmail(new Factory, $path);
                try {
                    $result = $api->sendMail($case['message']);
                } catch (\RuntimeException $error) {
                    self::assertSame($case['error'] ?? null, $error->getMessage());

                    continue;
                }
                self::assertSame($case['result'], $result);
                self::assertSame($case['args'], file($path.'.args', FILE_IGNORE_NEW_LINES));
                $mime = (string) file_get_contents($path.'.mime');
                self::assertStringContainsString('Hello World', $mime);
                self::assertStringContainsString('Message-ID: <sample@example.test>', $mime);
                self::assertStringNotContainsString('blind@example.test', $mime);
                self::assertStringNotContainsString("\r\n", $mime);
            }
        } finally {
            foreach ([$path, $path.'.args', $path.'.mime'] as $file) {
                if (is_file($file)) {
                    unlink($file);
                }
            }
            rmdir($dir);
        }
    }
}
