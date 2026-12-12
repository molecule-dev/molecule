<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Core;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class AIRegistryTest extends TestCase
{
    public function test_ai(): void
    {
        $this->compare('ai', Core\AI::class);
        $values = [null, ['known' => false], ['known' => true, 'upperBoundTokens' => 0], ['known' => true, 'upperBoundTokens' => 256, 'model' => 'fixture'], ['known' => true, 'upperBoundTokens' => INF], ['known' => true, 'upperBoundTokens' => -1], ['known' => true, 'upperBoundTokens' => '1']];
        foreach ($values as $i => $value) {
            $p = new class($value)
            {
                /** @param array<string,mixed>|null $value */
                public function __construct(private ?array $value) {}

                /** @param array<string,int> $image
                 * @return array<string,mixed>|null */
                public function estimateImageInputTokens(array $image): ?array
                {
                    return $this->value;
                }
            };
            self::assertSame(self::reference()['image'][$i], Core\AI::estimateImageInputTokens($p, ['width' => 400, 'height' => 300]));
        }
    }

    public function test_agents(): void
    {
        $this->compare('ai-agents', Core\AIAgents::class);
    }

    public function test_classification(): void
    {
        $this->compare('ai-classification', Core\AIClassification::class);
    }

    public function test_decisions(): void
    {
        $this->compare('ai-decisions', Core\AIDecisions::class);
    }

    public function test_rag(): void
    {
        $this->compare('ai-rag', Core\AIRag::class);
    }

    public function test_summarization(): void
    {
        $this->compare('ai-summarization', Core\AISummarization::class);
    }

    /** @return array<string,mixed> */
    private static function reference(): array
    {
        static $reference = null;

        return $reference ??= json_decode((new Process(['node', __DIR__.'/published/ai-registry.mjs']))->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    /** @param class-string<Core\NamedAI> $class */
    private function compare(string $type, string $class): void
    {
        $b = new Bonds;
        $p = new $class($b);
        $expected = self::reference()[$type];
        $step = 0;
        $snapshot = static function () use ($p, $expected, &$step): void {
            try {
                $current = $p->requireProvider();
            } catch (\LogicException $e) {
                $current = $e->getMessage();
            }
            $all = $p->getAllProviders();
            $entries = [];
            foreach ($all as $k => $v) {
                $entries[] = [$k, $v];
            }
            $state = [$p->hasProvider(), $p->hasProvider('a'), $p->getProvider(), $p->getProviderByName('b'), $entries, $current];
            self::assertSame($expected[$step++], json_decode(json_encode($state, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR));
        };
        $snapshot();
        $b->bond($type, 'a', (object) ['id' => 'direct']);
        $snapshot();
        $b->bond($type, 'b', (object) ['id' => 'also-direct']);
        $snapshot();
        $b->unbondAll($type);
        $p->setProvider('a', (object) ['id' => 'original']);
        $snapshot();
        $p->setProvider('b', (object) ['id' => 'other']);
        $snapshot();
        $p->setProvider('a', (object) ['id' => 'replaced']);
        $snapshot();
        $p->setProvider((object) ['id' => 'explicit']);
        $snapshot();
        $p->setProvider('c', (object) ['id' => 'third']);
        $snapshot();
        self::assertCount($step, $expected);
        self::assertSame($p->getProvider(), (new $class($b))->getProvider());
        $b->reset();
        self::assertFalse($p->hasProvider());
    }
}
