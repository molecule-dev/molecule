<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Providers\Handlebars;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class HandlebarsTest extends TestCase
{
    public function test_handlebars(): void
    {
        $process = new Process(['node', __DIR__.'/published/templates.mjs']);
        $ref = json_decode($process->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $provider = new Handlebars(['helpers' => ['upper' => static fn ($value) => strtoupper($value)], 'partials' => ['footer' => 'Bye {{user.name}}']]);
        self::assertCount(11, $ref['runs']);
        foreach ($ref['runs'] as $case) {
            $options = $case['options'] ?? [];
            if (isset($options['lower'])) {
                $options = ['helpers' => ['upper' => static fn ($value) => strtolower($value)]];
            }
            self::assertSame($case['result'], $provider->render($case['source'], $ref['data'], $options), $case['source']);
        }
        $provider->registerHelper('twice', static fn ($value) => $value.$value);
        $provider->registerPartial('custom', '{{twice user.name}}');
        self::assertCount(2, $ref['compiled']);
        foreach ($ref['compiled'] as $item) {
            $compiled = $provider->compile($item['source']);
            self::assertSame($item['source'], $compiled['source']);
            self::assertSame($item['id'], $compiled['id']);
            self::assertSame($item['result'], $provider->renderCompiled($compiled, $ref['data']));
            self::assertSame($item['again'], $provider->renderCompiled($compiled, ['active' => false, 'user' => ['name' => 'Bee']] + $ref['data']));
        }
    }
}
