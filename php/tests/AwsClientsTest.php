<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Aws\CommandInterface;
use Aws\Exception\AwsException;
use Aws\MockHandler;
use Aws\Result;
use Aws\SesV2\SesV2Client;
use GuzzleHttp\Psr7\Response;
use Illuminate\Http\Client\Factory;
use Molecule\Providers\AmazonTranslate;
use Molecule\Providers\SesMail;
use Molecule\Providers\TextractOcr;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class AwsClientsTest extends TestCase
{
    public function test_ocr(): void
    {
        $this->compare('ocr', 5);
    }

    public function test_translate(): void
    {
        $this->compare('translate', 6);
    }

    public function test_ses(): void
    {
        $this->compare('mail', 6);
    }

    private function compare(string $kind, int $n): void
    {
        $ref = new Process(['node', __DIR__.'/published/aws-clients.mjs'], null, ['AWS_EC2_METADATA_DISABLED' => 'true', 'AWS_SES_REGION' => 'us-east-1']);
        $cases = json_decode($ref->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$kind];
        self::assertCount($n, $cases);
        foreach ($cases as $case) {
            $handler = new MockHandler;
            $options = ['credentials' => false, 'region' => 'us-east-1', 'version' => 'latest', 'retries' => 0, 'handler' => $handler];
            $calls = [];
            foreach ($kind === 'translate' ? $case['response'] : [$case['response']] as $value) {
                $handler->append(static function (CommandInterface $command) use ($kind, $value, &$calls) {
                    $args = $command->toArray();
                    unset($args['@http'],$args['@context']);
                    if ($kind === 'ocr') {
                        $args['Document']['Bytes'] = base64_encode((string) $args['Document']['Bytes']);
                    }
                    if ($kind === 'mail') {
                        $mime = (string) $args['Content']['Raw']['Data'];
                        preg_match('/^Subject: (.*)$/mi', $mime, $m);
                        $args = ['from' => $args['FromEmailAddress'], 'to' => $args['Destination']['ToAddresses'], 'attachment' => str_contains($mime, 'filename=note.txt') && str_contains($mime, 'aW5saW5l'), 'subject' => trim($m[1] ?? '')];
                    }
                    $calls[] = $args;
                    if (is_int($value)) {
                        return new AwsException('vendor detail', $command, ['response' => new Response($value)]);
                    }

                    return new Result($value);
                });
            }
            $input = $case['input'];
            try {
                if ($kind === 'ocr') {
                    $input['data'] = $input['data'] === 'oversize' ? str_repeat('x', 5242881) : base64_decode($input['data']);
                    $actual = (new TextractOcr($options))->recognize($input);
                } elseif ($kind === 'translate') {
                    $provider = new AmazonTranslate($options);
                    $actual = $input === null ? $provider->getSupportedLanguages() : $provider->translate($input);
                    self::assertSame(['characterCount' => $case['count'], 'characterLimit' => INF], $provider->getUsage());
                } else {
                    $actual = (new SesMail(new Factory, new SesV2Client($options)))->sendMail($input);
                }
                self::assertArrayHasKey('result', $case);
                self::assertSame($case['result'], $actual);
            } catch (\RuntimeException|\InvalidArgumentException $error) {
                self::assertArrayHasKey('error', $case, $error->getMessage());
                self::assertSame($case['error'], $error->getMessage());
            }
            self::assertSame($case['calls'], $calls);
        }
    }
}
