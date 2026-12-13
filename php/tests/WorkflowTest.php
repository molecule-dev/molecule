<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\CI\Actions;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class WorkflowTest extends TestCase
{
    public function test_workflow_factories_and_yaml(): void
    {
        $node = new Process(['node', __DIR__.'/published/workflows.mjs']);
        $cases = json_decode($node->mustRun()->getOutput(), flags: JSON_THROW_ON_ERROR);
        self::assertCount(59, $cases);
        foreach ($cases as $index => $case) {
            self::assertInstanceOf(\stdClass::class, $case);
            $actual = $case->config;
            if (isset($case->name)) {
                $args = json_decode(json_encode($case->args, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR);
                $actual = match ($case->group) {
                    'step' => Actions::step($case->name, ...$args),'workflow' => Actions::workflow($case->name, ...$args),default => throw new \UnexpectedValueException('Invalid fixture group')
                };
                self::assertSame($case->path, Actions::workflowPath($case->name));
                self::assertSame(json_encode($case->config, JSON_THROW_ON_ERROR), json_encode($actual, JSON_THROW_ON_ERROR), $case->name);
            }
            self::assertSame($case->yaml, Actions::toYAML($actual), "case $index");
            self::assertSame($case->generated, Actions::generateWorkflow($actual), "case $index");
        }
    }
}
