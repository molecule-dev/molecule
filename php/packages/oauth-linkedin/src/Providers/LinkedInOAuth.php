<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\OAuthProvider;

final class LinkedInOAuth extends OAuthProvider
{
    public string $serverName {get => 'linkedin'; }

    protected string $label {get => 'LinkedIn'; }

    protected string $authorize {get => 'https://www.linkedin.com/oauth/v2/authorization'; }

    protected string $scope {get => 'openid profile email'; }

    protected string $token {get => 'https://www.linkedin.com/oauth/v2/accessToken'; }

    protected string $user {get => 'https://api.linkedin.com/v2/userinfo'; }

    /** @param array<string,mixed> $data
     * @return array<string,mixed> */
    protected function profile(array $data, string $id, ?string $email): array
    {

        $name = self::text($data['name'] ?? null);
        $parts = [self::text($data['given_name'] ?? null), self::text($data['family_name'] ?? null)];
        $avatar = self::text($data['picture'] ?? null);
        $emailVerified = $email !== null && ($data['email_verified'] ?? null) === true;
        $name ??= self::text(trim(implode(' ', $parts)));
        $username = ($email ?? $id).'@linkedin';

        return compact('name', 'avatar', 'emailVerified', 'username');
    }

    protected bool $pkce {get => false; }

    protected bool $subject {get => true; }

    protected bool $responseFirst {get => true; }

    protected bool $grantFirst {get => true; }
}
