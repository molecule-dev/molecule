<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Core\AIEmbeddings;
use Molecule\Core\AIVectorStore;
use Molecule\Core\SemanticSearch;
use Molecule\Core\StagingState;
use Molecule\Providers\ConsoleLogger;
use Molecule\Providers\Loglevel;
use Molecule\Providers\MemoryVectorStore;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class RuntimeUtilityTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(): array
    {
        return json_decode((new Process(['node', __DIR__.'/published/utility.mjs']))->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_staging(): void
    {
        $path = sys_get_temp_dir().'/stage-'.bin2hex(random_bytes(12));
        $state = new StagingState;
        $file = $state->statePath($path);
        self::assertSame($path.'/.molecule/staging.json', $file);
        try {
            foreach ($this->reference()['stages'] as $step) {
                $method = $step['method'];
                if ($method === 'corrupt') {
                    file_put_contents($file, '{');
                } else {
                    try {
                        $result = $state->$method($path, ...$step['args']);
                        self::assertArrayNotHasKey('error', $step);
                        self::assertSame($step['result'] ?? null, $result);
                    } catch (RuntimeException $error) {
                        self::assertSame($step['error'], $error->getMessage());
                    }
                }
                self::assertSame($step['bytes'], is_file($file) ? file_get_contents($file) : null);
            }
        } finally {
            if (is_file($file)) {
                unlink($file);
            }
            if (is_dir(dirname($file))) {
                rmdir(dirname($file));
            }
            if (is_dir($path)) {
                rmdir($path);
            }
        }
    }

    public function test_semantic(): void
    {
        $data = $this->reference();
        $bonds = new Bonds;
        $embeddings = new AIEmbeddings($bonds);
        $vectors = new AIVectorStore($bonds);
        $search = new SemanticSearch($embeddings, $vectors);
        $fixture = new class
        {
            /** @var list<mixed> */
            public array $calls = [];

            /** @return list<int> */
            private function vector(string $text): array
            {
                return match ($text) {
                    'red' => [1, 0],'green' => [0, 1],default => [1, 1]
                };
            }

            /** @param list<string> $texts
             * @return list<list<int>> */
            public function embedDocuments(array $texts): array
            {
                $this->calls[] = ['documents', $texts];

                return array_map($this->vector(...), $texts);
            }

            /** @return list<int> */
            public function embedQuery(string $query): array
            {
                $this->calls[] = ['query', $query];

                return $this->vector($query);
            }

            /** @param array{input:string|list<string>,model:string} $params
             * @return array{embeddings:list<list<int>>} */
            public function embed(array $params): array
            {
                $this->calls[] = [$params['model'], $params['input']];

                return ['embeddings' => array_map($this->vector(...), (array) $params['input'])];
            }
        };
        $embeddings->setProvider($fixture);
        $vectors->setProvider(new MemoryVectorStore);
        foreach ($data['searches'] as $step) {
            $method = $step['method'];
            $result = $search->$method($step['params']);
            if ($method !== 'search') {
                self::assertSame($step['result'] ?? null, $result);

                continue;
            }
            self::assertCount(count($step['result']), $result);
            foreach ($step['result'] as $i => $expected) {
                $actual = $result[$i];
                self::assertEqualsWithDelta($expected['score'], $actual['score'], 1e-12);
                unset($expected['score'],$actual['score']);
                ksort($expected);
                ksort($actual);
                self::assertSame($expected, $actual);
            }
        }
        self::assertSame($data['calls'], $fixture->calls);
    }

    public function test_loglevel(): void
    {
        $logs = [];
        $logger = new Loglevel(new ConsoleLogger(static function (string $level, array $args) use (&$logs): void {
            $logs[] = [$level === 'debug' ? 'log' : $level, ...$args];
        }));
        foreach ($this->reference()['logging'] as $step) {
            $logger->setLevel($step['name']);
            self::assertSame($step['name'], $logger->getLevel());
            $named = $logger->createLogger(['name' => 'named', 'level' => 'error']);
            foreach (['trace', 'debug', 'info', 'warn', 'error'] as $method) {
                $logger->$method($method, 42);
                $named->$method('named', $method);
            }
            self::assertSame($step['logs'], $logs);
            $logs = [];
        }
    }
}
