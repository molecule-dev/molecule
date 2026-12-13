<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\OAuthProvider;

final class GoogleOAuth extends OAuthProvider
{
    public string $serverName {get => 'google'; }

    protected string $label {get => 'Google'; }

    protected string $authorize {get => 'https://accounts.google.com/o/oauth2/v2/auth'; }

    protected string $scope {get => 'openid email profile'; }

    protected string $token {get => 'https://www.googleapis.com/oauth2/v4/token'; }

    protected string $user {get => 'https://www.googleapis.com/oauth2/v3/userinfo'; }

    /** @param array<string,mixed> $data
     * @return array<string,mixed> */
    protected function profile(array $data, string $id, ?string $email): array
    {

        $name = self::text($data['name'] ?? null);
        $parts = [self::text($data['given_name'] ?? null), self::text($data['family_name'] ?? null)];
        $avatar = self::text($data['picture'] ?? null);
        $emailVerified = $email !== null && ($data['email_verified'] ?? null) === true;
        $name ??= self::text(trim(implode(' ', $parts)));
        $username = ($email ?? $id).'@google';
        $emailVerified = $emailVerified || ($email !== null && ($data['verified_email'] ?? null) === true);

        return compact('name', 'avatar', 'emailVerified', 'username');
    }

    protected bool $subject {get => true; }
}
