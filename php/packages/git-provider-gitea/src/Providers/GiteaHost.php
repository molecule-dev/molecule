<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\Factory;

final readonly class GiteaHost extends GitHost
{
    public function __construct(Factory $http)
    {
        parent::__construct($http, 'gitea', 'Gitea', 'gitea.com', ['kind' => 'oauth', 'authorizeUrl' => 'https://gitea.com/login/oauth/authorize', 'tokenUrl' => 'https://gitea.com/login/oauth/access_token', 'scope' => 'write:repository'], 'x-access-token');
    }
}
