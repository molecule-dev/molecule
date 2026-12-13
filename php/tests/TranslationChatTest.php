<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Core\AI;
use Molecule\Core\MediaChatError;
use Molecule\Providers\LlmTranslation;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class TranslationChatTest extends TestCase
{
    public function test_translation(): void
    {
        $proc = new Process(['node', __DIR__.'/published/translate.mjs']);
        $data = json_decode($proc->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $cases = $data['cases'];
        self::assertCount(8, $cases);

        foreach ($cases as $i => $case) {
            $mock = new class($case['answers'])
            {
                /** @var list<array<string,mixed>> */
                public array $calls = [];

                /** @param list<string|list<string>|null> $answers */
                public function __construct(private array $answers) {}

                /** @param array<string,mixed> $params
                 * @return \Generator<int,array<string,mixed>> */
                public function chat(array $params): \Generator
                {
                    $this->calls[] = $params;
                    $text = array_shift($this->answers);
                    if ($text === null) {
                        yield ['type' => 'error', 'message' => 'Bad input', 'errorKey' => 'test.input'];

                        return;
                    }

                    yield ['type' => 'text', 'content' => is_string($text) ? $text : 'prefix '.json_encode(['translations' => $text], JSON_THROW_ON_ERROR).' end'];
                }
            };
            $ai = new AI(new Bonds);
            $ai->setProvider('test', $mock);
            $provider = new LlmTranslation($ai, $case['config']);
            self::assertSame($data['languages'], $provider->getSupportedLanguages());
            try {
                $result = $provider->translate($case['input']);
                self::assertSame($case['result'], $result);
            } catch (MediaChatError $e) {
                self::assertSame($case['error'], $e->getMessage());
                self::assertSame($case['key'], $e->errorKey);
            }
            self::assertSame($case['calls'], $mock->calls, "calls $i");
            self::assertSame(['characterCount' => $case['count'], 'characterLimit' => INF], $provider->getUsage());
        }
    }
}
