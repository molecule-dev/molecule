<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\Factory;

final readonly class GitLabHost extends GitHost
{
    public function __construct(Factory $http)
    {
        parent::__construct($http, 'gitlab', 'GitLab', 'gitlab.com', ['kind' => 'oauth', 'authorizeUrl' => 'https://gitlab.com/oauth/authorize', 'tokenUrl' => 'https://gitlab.com/oauth/token', 'scope' => 'read_api read_repository write_repository'], 'oauth2');
    }
}
