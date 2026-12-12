<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\Dictionary;

final class SimpleI18n extends Dictionary
{
    /** @param list<array<string,mixed>> $initialLocales
     * @param (\Closure(): float)|null $nowMs */
    public function __construct(string $initialLocale = 'en', array $initialLocales = [], ?\Closure $nowMs = null)
    {
        $this->nowMs = $nowMs;
        $this->simple = true;
        $this->locale = $initialLocale;
        foreach ($initialLocales as $config) {
            $this->addLocale($config + ['translations' => []]);
        }
        if (! isset($this->locales['en'])) {
            $this->addLocale(['code' => 'en', 'name' => 'English', 'direction' => 'ltr', 'translations' => []]);
        }
    }
}
