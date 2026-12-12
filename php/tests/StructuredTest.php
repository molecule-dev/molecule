<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\AI\DocumentExtraction;
use Molecule\AI\EmailComposer;
use Molecule\AI\QuizGeneration;
use Molecule\Bonds;
use Molecule\Core\AI;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class StructuredTest extends TestCase
{
    public function test_email(): void
    {
        $this->compare(EmailComposer::class, 19);
    }

    public function test_quiz(): void
    {
        $this->compare(QuizGeneration::class, 5);
    }

    public function test_documents(): void
    {
        $this->compare(DocumentExtraction::class, 2);
    }

    /** @param class-string<EmailComposer|DocumentExtraction|QuizGeneration> $class */
    private function compare(string $class, int $count): void
    {
        $node = new Process(['node', __DIR__.'/published/structured.mjs']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $ai = new AI(new Bonds);
        $provider = new class
        {
            /** @var list<array<string,mixed>> */
            public array $events = [];

            /** @var array<string,mixed> */
            public array $params = [];

            /** @param array<string,mixed> $request
             * @return iterable<array<string,mixed>> */
            public function chat(array $request): iterable
            {
                $this->params = $request;
                yield from $this->events;
            }
        };
        $ai->setProvider($provider);
        $pipeline = new $class($ai);
        $calls = 0;
        foreach ($ref as $case) {
            if (! method_exists($pipeline, $case['method'])) {
                continue;
            }
            $provider->events = $case['events'];
            $result = $pipeline->{$case['method']}($case['options']);
            self::assertEquals($case['request'], $provider->params);
            self::assertJsonStringEqualsJsonString($case['result'], json_encode($result, JSON_THROW_ON_ERROR));
            if ($pipeline instanceof DocumentExtraction) {
                self::assertSame($case['missing'], $pipeline->missingRequiredFields($result, $case['options']['fields']));
            }
            $calls++;
        }
        self::assertSame($count, $calls);
    }
}
