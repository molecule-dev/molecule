<?php

declare(strict_types=1);

namespace Molecule\Tests;

use InvalidArgumentException;
use Molecule\Providers\Environment;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class EnvironmentTest extends TestCase
{
    public function test_layered_env_file_matches_npm(): void
    {
        $dir = sys_get_temp_dir().'/molecule-env-'.bin2hex(random_bytes(12));
        mkdir($dir, 0700);
        $layers = [$dir.'/lower', $dir.'/upper'];
        $key = 'TEST_PHP_EXAMPLE';
        $original = getenv($key);
        $values = ['simple', 'a "quoted" # value', "line\n\t\\n", ''];
        try {
            file_put_contents($layers[0], "$key=lower\n");
            $start = "# ignored\nSIMPLE=value\n$key=upper\n";
            file_put_contents($layers[1], $start);
            $node = new Process(['node', __DIR__.'/published/environment.mjs'], null, [$key => 'system']);
            $node->setInput(json_encode(compact('layers', 'values'), JSON_THROW_ON_ERROR))->mustRun();
            $expected = json_decode($node->getOutput(), true, flags: JSON_THROW_ON_ERROR);
            file_put_contents($layers[1], $start);
            $_ENV[$key] = 'system';
            $env = new Environment($layers);
            $overriding = new Environment($layers, true);
            $result = [$env->get($key), $overriding->get($key)];
            $overriding->syncToEnv([$key]);
            $result[] = getenv($key);
            foreach ($values as $value) {
                $env->set($key, $value);
                $result[] = $env->get($key);
                $result[] = file_get_contents($layers[1]);
                self::assertSame($value, (new Environment($layers, true))->get($key));
                self::assertSame(0600, fileperms($layers[1]) & 0777);
            }
            $env->delete($key);
            $result[] = $env->get($key);
            $result[] = file_get_contents($layers[1]);
            foreach ([['8X', 'v'], ['BAD-KEY', 'bad'], ['KEY', "a\0b"]] as [$name,$invalid]) {
                try {
                    $env->set($name, $invalid);
                } catch (InvalidArgumentException $exception) {
                    $result[] = $exception->getMessage();
                }
            }
            self::assertSame($expected, $result);
        } finally {
            unset($_ENV[$key],$_SERVER[$key]);
            putenv($original === false ? $key : "$key=$original");
            foreach (glob($dir.'/*') ?: [] as $path) {
                unlink($path);
            }
            rmdir($dir);
        }
    }
}
