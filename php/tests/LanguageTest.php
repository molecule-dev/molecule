<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Core\AI;
use Molecule\Core\I18n;
use Molecule\Providers\LlmClassifier;
use Molecule\Providers\LlmSummary;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class LanguageTest extends TestCase
{
    public function test_classification(): void
    {
        $this->compare('classify', 8);
    }

    public function test_summarization(): void
    {
        $this->compare('summarize', 10);
    }

    private function compare(string $method, int $count): void
    {
        $proc = new Process(['node', __DIR__.'/published/language.mjs']);
        $cases = json_decode($proc->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$method];
        self::assertCount($count, $cases);
        foreach ($cases as $i => $case) {
            $mock = new class($case['answers'])
            {
                /** @var list<array<string,mixed>> */
                public array $calls = [];

                /** @param list<string|null> $answers */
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
                    yield ['type' => 'text', 'content' => substr($text, 0, 2)];
                    yield ['type' => 'text', 'content' => substr($text, 2)];
                    yield ['type' => 'done', 'usage' => ['inputTokens' => 9, 'outputTokens' => 3]];
                }
            };
            $b = new Bonds;
            $ai = new AI($b);
            $ai->setProvider('test', $mock);
            $t = new I18n($b);
            try {
                $actual = $method === 'classify' ? (new LlmClassifier($ai, $t))->classify($case['input']) : (new LlmSummary($ai, $t, ['model' => 'default']))->summarize($case['input']);
                self::assertSame($case['result'], json_decode(json_encode($actual, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR), "case $i");
            } catch (\RuntimeException $e) {
                self::assertSame($case['error'], $e->getMessage(), "error $i");
            }
            self::assertSame($case['calls'], $mock->calls, "calls $i");
        }
    }
}
