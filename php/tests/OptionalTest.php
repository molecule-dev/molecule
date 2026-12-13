<?php

declare(strict_types=1);

namespace Molecule\Tests;

use LogicException;
use Molecule\Bonds;
use Molecule\Core\OptionalService;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class OptionalTest extends TestCase
{
    /** @return iterable<string,array{string,class-string<OptionalService>,array<mixed>}> */
    public static function services(): iterable
    {
        $node = new Process(['node', __DIR__.'/published/optional.mjs']);
        $output = json_decode($node->mustRun()->getOutput(), false, flags: JSON_THROW_ON_ERROR);
        $classes = json_decode((string) file_get_contents(__DIR__.'/fixtures/optional.json'), true, flags: JSON_THROW_ON_ERROR);
        foreach ($classes as $pkg => [$class,$category]) {
            $service = 'Molecule\\Core\\'.$class;
            if (! is_subclass_of($service, OptionalService::class)) {
                throw new LogicException("Missing core service $service");
            }
            yield '@molecule/api-'.$pkg => [$category, $service, $output->$pkg];
        }
    }

    /** @param class-string<OptionalService> $class
     * @param array<mixed> $expected */
    #[DataProvider('services')]
    public function test_optional_provider(string $category, string $class, array $expected): void
    {
        $registry = new Bonds;
        $core = new $class($registry);
        $actual = [];
        $inspect = static function (?string $name = null) use ($core, &$actual): void {
            $actual[] = $core->hasProvider($name);
            $actual[] = $core->getProvider($name);
            try {
                $actual[] = $core->requireProvider($name);
            } catch (LogicException $error) {
                $actual[] = $error->getMessage();
            }
        };
        $inspect();
        try {
            $registry->validateBonds();
        } catch (LogicException $error) {
            $actual[] = $error->getMessage();
        }
        $core->setProvider((object) ['id' => 1]);
        $inspect();
        $provider = (object) ['id' => 2];
        $core->setProvider($provider);
        self::assertSame($provider, $core->requireProvider());
        $actual[] = $registry->get($category);
        if ($category === 'code-sandbox') {
            $inspect('custom');
            $core->setProvider((object) ['id' => 3], 'custom');
            $inspect('custom');
            $inspect();
        }
        $registry->unbondAll($category);
        $inspect();
        $core->setProvider((object) ['id' => 4]);
        $registry->validateBonds();
        self::assertSame(json_encode($expected, JSON_THROW_ON_ERROR), json_encode($actual, JSON_THROW_ON_ERROR));
    }
}
