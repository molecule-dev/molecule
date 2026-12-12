<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\Factory;

final readonly class SmolForgeHost extends GitHost
{
    public function __construct(Factory $http)
    {
        parent::__construct($http, 'smolforge', 'SmolForge', 'forge.smol.ai', ['kind' => 'pat', 'tokensUrl' => 'https://forge.smol.ai/settings/tokens'], null);
    }
}
