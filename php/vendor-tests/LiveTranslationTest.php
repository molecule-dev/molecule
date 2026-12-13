<?php

declare(strict_types=1);

namespace Molecule\VendorTests;

use Molecule\Providers\DeepLTranslation;
use Molecule\Providers\GoogleTranslation;
use PHPUnit\Framework\TestCase;

final class LiveTranslationTest extends TestCase
{
    public function test_google(): void
    {
        if (! getenv('GOOGLE_TRANSLATE_API_KEY')) {
            self::markTestSkipped('Requires Google Translate credentials.');
        }
        $provider = new GoogleTranslation(['baseUrl' => 'https://translation.googleapis.com']);
        $languages = $provider->getSupportedLanguages('target');
        self::assertContains('fr', array_column($languages, 'language'));
        self::assertContains('es', array_column($languages, 'language'));
    }

    public function test_deepl(): void
    {
        $key = getenv('DEEPL_API_KEY');
        if (! $key) {
            self::markTestSkipped('Requires DeepL credentials.');
        }
        $provider = new DeepLTranslation(['baseUrl' => str_ends_with($key, ':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com']);
        $languages = $provider->getSupportedLanguages('target');
        self::assertContains('FR', array_column($languages, 'language'));
        self::assertContains('ES', array_column($languages, 'language'));
        $usage = $provider->getUsage();
        self::assertGreaterThanOrEqual(0, $usage['characterCount']);
        self::assertGreaterThan(0, $usage['characterLimit']);
    }
}
