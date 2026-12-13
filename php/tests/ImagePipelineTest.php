<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\AI\ImagePipeline;
use Molecule\Bonds;
use Molecule\Core\AI;
use Molecule\Core\AIImageGeneration;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class ImagePipelineTest extends TestCase
{
    public function test_pipeline(): void
    {
        $node = new Process(['node', __DIR__.'/published/pipeline.mjs']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $bonds = new Bonds;
        $ai = new AI($bonds);
        $images = new AIImageGeneration($bonds);
        $pipeline = new ImagePipeline($ai, $images);
        self::assertSame($ref['offline'], [$pipeline->runImageGeneration($ref['base']), $pipeline->enhancePrompt($ref['base'])]);
        $provider = new class
        {
            /** @var array<string,mixed> */
            public array $params = [];

            /** @var array<mixed> */
            public array $response = [];

            /** @param array<string,mixed> $params
             * @return array<mixed> */
            public function generate(array $params): array
            {
                $this->params = $params;
                if (isset($this->response['error'])) {
                    throw new RuntimeException($this->response['error']);
                }

                return $this->response;
            }

            /** @param array<string,mixed> $params
             * @return iterable<mixed> */
            public function chat(array $params): iterable
            {
                $this->params = $params;
                yield from $this->response;
            }
        };
        $ai->setProvider('fixture', $provider);
        $images->setProvider($provider);
        self::assertCount(6, $ref['images']);
        foreach ($ref['images'] as $case) {
            $provider->response = $case['reply'];
            self::assertSame($case['result'], $pipeline->runImageGeneration($case['options']));
            self::assertSame($case['request'], $provider->params);
        }
        self::assertCount(4, $ref['prompts']);
        foreach ($ref['prompts'] as $case) {
            $provider->response = $case['events'];
            self::assertSame($case['result'], $pipeline->enhancePrompt($case['options']));
            self::assertSame($case['request'], $provider->params);
        }
    }
}
