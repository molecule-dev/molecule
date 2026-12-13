<?php

declare(strict_types=1);

namespace Molecule\Tests;

use LogicException;
use Molecule\Bonds;
use Molecule\Core\Service;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;
use ReflectionClass;
use RuntimeException;
use Symfony\Component\Process\Process;

final class CoreTest extends TestCase
{
    /** @return iterable<string,array{string,class-string<Service>,array<string,mixed>}> */
    public static function services(): iterable
    {
        $node = new Process(['node', __DIR__.'/published/core.mjs']);
        $results = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $classes = json_decode((string) file_get_contents(__DIR__.'/fixtures/core.json'), true, flags: JSON_THROW_ON_ERROR);
        foreach ($classes as $category => $class) {
            $name = '@molecule/api-'.$category;
            $service = 'Molecule\\Core\\'.$class;
            if (! is_subclass_of($service, Service::class)) {
                throw new LogicException("Missing core service $service");
            }
            yield $name => [$category, $service, $results[$name]];
        }
    }

    /**
     * @param  class-string<Service>  $class
     * @param  array<string,mixed>  $expected
     */
    #[DataProvider('services')]
    public function test_published_service(string $category, string $class, array $expected): void
    {
        $registry = new Bonds;
        $core = new $class($registry);
        $state = [$core->hasProvider()];
        try {
            $core->getProvider();
            self::fail('Unconfigured core accepted');
        } catch (LogicException $exception) {
            $state[] = $exception->getMessage();
        }
        $first = new class
        {
            /** @var list<array{string,array<mixed>}> */
            public array $calls = [];

            /** @param array<mixed> $args
             * @return array{method:string,args:array<mixed>} */
            public function __call(string $method, array $args): array
            {
                $this->calls[] = [$method, $args];

                return compact('method', 'args');
            }
        };
        $core->setProvider($first);
        array_push($state, $core->hasProvider(), $core->getProvider() === $first, $registry->get($category) === $first);
        $registry->validateBonds();
        $methods = [];
        foreach ((new ReflectionClass($class))->getMethods() as $method) {
            if ($method->isPublic() && $method->class === $class) {
                $methods[] = $method->name;
            }
        }
        sort($methods);
        self::assertSame($expected['methods'], $methods);
        $responses = [];
        foreach ($expected['samples'] as [$method,$args]) {
            $responses[] = method_exists($core, 'getOptionalProvider') && $method === 'getOptionalProvider' ? $core->getOptionalProvider() === $first : $core->$method(...$args);
        }
        self::assertSame($expected['calls'], $first->calls);
        self::assertSame($expected['responses'], $responses);
        $second = new class
        {
            /** @param array<mixed> $args */
            public function __call(string $method, array $args): never
            {
                throw new RuntimeException("rejected $method");
            }
        };
        $core->setProvider($second);
        $state[] = $core->getProvider() === $second;
        foreach ($expected['samples'] as [$method,$args]) {
            try {
                if (method_exists($core, 'getOptionalProvider') && $method === 'getOptionalProvider') {
                    $state[] = $core->getOptionalProvider() === $second;
                } else {
                    $core->$method(...$args);
                }
            } catch (RuntimeException $error) {
                $state[] = $error->getMessage();
            }
        }
        $registry->unbond($category);
        $state[] = $core->hasProvider();
        if (method_exists($core, 'getOptionalProvider')) {
            $state[] = $core->getOptionalProvider();
        }
        self::assertSame($expected['state'], $state);
        $validation = null;
        try {
            $registry->validateBonds();
        } catch (LogicException $e) {
            $validation = $e->getMessage();
        }
        self::assertSame($expected['validation'], $validation);
        $core->setProvider(new \stdClass);
        foreach ($expected['samples'] as [$method,$args]) {
            if (! array_key_exists($method, $expected['unsupported'])) {
                continue;
            }
            try {
                $outcome = $core->$method(...$args);
            } catch (LogicException $e) {
                $outcome = $e->getMessage();
            }
            self::assertSame($expected['unsupported'][$method], $outcome);
        }
    }
}
