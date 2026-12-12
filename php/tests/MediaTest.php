<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Core\AI;
use Molecule\Core\MediaChatError;
use Molecule\Providers\LlmOcr;
use Molecule\Providers\LlmSpeech;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class MediaTest extends TestCase
{
    public function test_ocr(): void
    {
        $this->compare('ocr');
    }

    public function test_speech(): void
    {
        $this->compare('ai-speech');
    }

    private function compare(string $name): void
    {
        $ref = new Process(['node', __DIR__.'/published/media.mjs']);
        $cases = json_decode($ref->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$name];
        self::assertCount(8, $cases);
        foreach ($cases as $case) {
            $mock = new class($case['answer'])
            {
                /** @var list<array<string,mixed>> */
                public array $calls = [];

                public function __construct(private ?string $text) {}

                /** @param array<string,mixed> $params
                 * @return \Generator<int,array<string,mixed>> */
                public function chat(array $params): \Generator
                {
                    $this->calls[] = $params;
                    yield ['type' => 'start'];
                    if ($this->text === null) {
                        yield ['type' => 'error', 'errorKey' => 'test.invalid', 'message' => 'Bad request'];

                        return;
                    }
                    yield ['type' => 'text', 'content' => substr($this->text, 0, 3)];
                    yield ['type' => 'text', 'content' => substr($this->text, 3)];
                    yield ['type' => 'done'];
                }
            };
            $ai = new AI(new Bonds);
            $ai->setProvider($mock);
            $bytes = str_repeat(chr(243), $case['length']);
            try {
                $result = $name === 'ocr' ? (new LlmOcr($ai, $case['config']))->recognize(['data' => $bytes, 'mimeType' => 'image/png'], $case['options']) : (new LlmSpeech($ai, $case['config']))->transcribe(['audio' => $bytes] + $case['options']);
                self::assertSame($case['result'], $result);
            } catch (\InvalidArgumentException|MediaChatError $error) {
                self::assertSame($case['error'], $error->getMessage());
                self::assertSame($case['key'] ?? null, $error->errorKey ?? null);
            }
            self::assertSame($case['calls'], json_decode(json_encode($mock->calls, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR));
        }
    }
}
