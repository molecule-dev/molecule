<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\Factory;

final readonly class GitHubHost extends GitHost
{
    public function __construct(Factory $http)
    {
        parent::__construct($http, 'github', 'GitHub', 'github.com', ['kind' => 'oauth', 'authorizeUrl' => 'https://github.com/login/oauth/authorize', 'tokenUrl' => 'https://github.com/login/oauth/access_token', 'scope' => 'repo'], 'x-access-token');
    }
}
