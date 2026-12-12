<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\OAuthProvider;

final class GitLabOAuth extends OAuthProvider
{
    public string $serverName {get => 'gitlab'; }

    protected string $label {get => 'GitLab'; }

    protected string $authorize {get => 'https://gitlab.com/oauth/authorize'; }

    protected string $scope {get => 'read_user'; }

    protected string $token {get => 'https://gitlab.com/oauth/token'; }

    protected string $user {get => 'https://gitlab.com/api/v4/user'; }

    protected bool $stateFirst {get => true; }

    protected bool $numericId {get => true; }

    /** @param array<string,mixed> $data
     * @return array<string,mixed> */
    protected function profile(array $data, string $id, ?string $email): array
    {
        $username = (self::text($data['username'] ?? null) ?? $id).'@gitlab';
        $name = self::text($data['name'] ?? null);
        $bio = self::text($data['bio'] ?? null);
        $avatar = self::text($data['avatar_url'] ?? null);
        $date = self::text($data['confirmed_at'] ?? null);
        $emailVerified = $email !== null && $date !== null &&
            preg_match('/^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/D', $date, $m) === 1 &&
            checkdate((int) $m[2], (int) $m[3], (int) $m[1]);

        return compact('username', 'name', 'bio', 'avatar', 'emailVerified');
    }
}
