<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Core\Dictionary;
use Molecule\Core\I18n;
use Molecule\Providers\SimpleI18n;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class IntlTest extends TestCase
{
    public function test_core(): void
    {
        $ref = $this->reference();
        self::assertCount(8, $ref['core']);
        self::assertCount(48, $ref['plurals']);
        foreach ($ref['plurals'] as [$n,$locale,$plural]) {
            self::assertSame($plural, Dictionary::getPluralForm($n, $locale));
        }
        $this->compare(new I18n(new Bonds), $ref['core']);
        $this->compare(new Dictionary(nowMs: static fn (): float => 1767225600000.0), $ref['default']);
    }

    public function test_simple(): void
    {
        $api = new I18n(new Bonds);
        $api->setProvider(new SimpleI18n(nowMs: static fn (): float => 1767225600000.0));
        $this->compare($api->getProvider(), $this->reference()['simple']);
    }

    /** @return array<string,mixed> */
    private function reference(): array
    {
        $node = new Process(['node', __DIR__.'/published/intl.mjs'], null, ['TZ' => 'UTC']);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    /** @param list<array<string,mixed>> $cases */
    private function compare(object $provider, array $cases): void
    {
        self::assertNotEmpty($cases);
        foreach ($cases as $case) {
            $method = $case['method'];
            $args = $case['args'];
            if ($method === 'formatRelativeTime') {
                $args[0] += 1767225600000;
            }
            try {
                $value = $provider->$method(...$args);
                self::assertArrayHasKey('value', $case);
                self::assertSame($case['value'], $value, $method.' '.json_encode($args));
            } catch (\InvalidArgumentException $error) {
                self::assertSame($case['error'], $error->getMessage());
            }
        }
    }
}
