<?php

declare(strict_types=1);

namespace Molecule\Tests;

use LogicException;
use Molecule\Bonds;
use Molecule\Core\Config;
use Molecule\Core\Sitemap;
use Molecule\Providers\EnvConfig;
use Molecule\Providers\XmlSitemap;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class ConfigXmlTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(): array
    {
        $node = new Process(['node', __DIR__.'/published/config-xml.mjs']);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    private function error(callable $fn): string
    {
        try {
            $fn();
        } catch (LogicException $e) {
            return $e->getMessage();
        }
        self::fail('Expected exception');
    }

    public function test_config(): void
    {
        $ref = $this->reference();
        $config = new Config(new Bonds);
        $checks = [$config->hasProvider(), $this->error($config->getProvider(...))];
        $config->setProvider(new \stdClass);
        $checks[] = $this->error(fn () => $config->validate([]));
        $provider = new EnvConfig($ref['values']);
        $config->setProvider($provider);
        array_push($checks, $config->hasProvider(), $config->getProvider() === $provider, $config->getRequired('b'), $this->error(fn () => $config->getRequired('missing')));
        foreach ([...array_keys($ref['values']), 'missing'] as $key) {
            self::assertIsString($key);
            $checks[] = [$config->has($key), $config->get($key, 3), $config->getString($key, 'fallback'), $config->getNumber($key, 11), $config->getBoolean($key, true), $config->getJson($key, 'bad-json')];
        }
        $checks[] = $config->validate([]);
        $checks[] = $config->validate($ref['schema']);
        $provider->set('flag', false);
        $provider->set('array', [1, 2, null]);
        $checks[] = $provider->getAll();
        self::assertSame(json_encode($ref['checks'], JSON_THROW_ON_ERROR), json_encode($checks, JSON_THROW_ON_ERROR));
    }

    public function test_xml(): void
    {
        $ref = $this->reference();
        $sitemap = new Sitemap(new Bonds);
        $loc = $ref['loc'];
        $maps = [$sitemap->hasProvider(), $this->error($sitemap->getProvider(...))];
        foreach ([false, true] as $pretty) {
            $p = new XmlSitemap($pretty, $loc);
            $sitemap->setProvider($p);
            $sitemap->addUrl($ref['url']);
            $sitemap->addUrl(['loc' => $loc]);
            array_push($maps, $sitemap->hasProvider(), $sitemap->getProvider() === $p, $sitemap->generate(), $sitemap->generate(), $sitemap->generateIndex([$loc, $loc]), $sitemap->rss($ref['feed']), $sitemap->atom($ref['atom']));
        }
        self::assertSame($ref['maps'], $maps);
    }
}
