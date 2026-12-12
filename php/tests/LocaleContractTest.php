<?php

declare(strict_types=1);

namespace Molecule\Tests;

use InvalidArgumentException;
use Molecule\Catalogs\Locales;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class LocaleContractTest extends TestCase
{
    /** @return iterable<string, array{string, array<string, array<string,string>>}> */
    public static function packages(): iterable
    {
        $reference = self::reference();
        foreach ($reference['dictionaries'] as $name => $exports) {
            yield $name => [$name, $exports];
        }
    }

    /** @param array<string, array<string,string>> $exports */
    #[DataProvider('packages')]
    public function test_published_dictionaries(string $package, array $exports): void
    {
        $catalog = new Locales($package);
        self::assertArrayHasKey('en', $exports);
        self::assertSame($exports, $catalog->exports());
        self::assertCount(count($exports), $catalog->languages());
        foreach ($catalog->languages() as $locale) {
            $messages = $exports[$locale === 'zh-TW' ? 'zhTW' : $locale];
            self::assertSame($messages, $catalog->messages($locale));
            foreach ($messages as $key => $text) {
                self::assertSame($text, $catalog->t($key, $locale));
            }
        }
    }

    public function test_translation_fallback_and_interpolation(): void
    {
        $catalog = new Locales('@molecule/api-locales-user');
        foreach (self::reference()['samples'] as $sample) {
            self::assertSame($sample['result'], $catalog->t(
                $sample['key'], $sample['locale'], $sample['values'], $sample['defaultValue'],
            ));
        }
    }

    public function test_package_cannot_escape_catalog(): void
    {
        $this->expectException(InvalidArgumentException::class);
        new Locales('@molecule/api-locales-../ai-models');
    }

    /** @return array{dictionaries: array<string, array<string, array<string,string>>>, samples: list<array{key:string, locale:string, values:array<string, scalar>|null, defaultValue:?string, result:string}>} */
    private static function reference(): array
    {
        static $reference;

        return $reference ??= json_decode((new Process(['node', __DIR__.'/published/locales.mjs']))->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }
}
