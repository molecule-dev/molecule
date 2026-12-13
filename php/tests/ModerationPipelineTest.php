<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Core\AI;
use Molecule\Core\Database;
use Molecule\Core\DataStore;
use Molecule\Core\Logger;
use Molecule\Core\ModerationPipeline;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class ModerationPipelineTest extends TestCase
{
    public function test_decisions(): void
    {
        $node = new Process(['node', __DIR__.'/published/moderate.mjs']);
        $data = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertSame($data['policy'], ModerationPipeline::DEFAULT_POLICY);
        self::assertCount(8, $data['cases']);
        foreach ($data['cases'] as $case) {
            $bonds = new Bonds;
            $ai = new AI($bonds);
            $chat = new class($case['answer'])
            {
                /** @var list<array<string,mixed>> */
                public array $calls = [];

                public function __construct(private ?string $answer) {}

                /** @param array<string,mixed> $params
                 * @return \Generator<int,array<string,mixed>> */
                public function chat(array $params): \Generator
                {
                    $this->calls[] = $params;
                    yield $this->answer === null ? ['type' => 'error', 'message' => 'private'] : ['type' => 'text', 'content' => $this->answer];
                }
            };
            $ai->setProvider($chat);
            $db = new Database($bonds);
            $store = $this->createStub(DataStore::class);
            $rows = [];
            $store->method('create')->willReturnCallback(static function ($table, $row) use (&$rows) {
                $rows[] = [$table, $row];

                return ['data' => $row, 'affected' => 1];
            });
            $db->setStore($store);
            $logger = new Logger($bonds);
            $logger->setLevel('silent');
            $pipeline = new ModerationPipeline($ai, $db, $logger);
            $result = $pipeline->moderate($case['input']);
            self::assertSame($case['calls'], $chat->calls);
            self::assertSame($case['result'], json_decode(json_encode($result, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR));
            self::assertSame($case['rows'], json_decode(json_encode($rows, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR));
        }
    }
}
