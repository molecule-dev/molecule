<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\OAuthProvider;

final class DiscordOAuth extends OAuthProvider
{
    public string $serverName {get => 'discord'; }

    protected string $label {get => 'Discord'; }

    protected string $authorize {get => 'https://discord.com/oauth2/authorize'; }

    protected string $scope {get => 'identify email'; }

    protected string $token {get => 'https://discord.com/api/oauth2/token'; }

    protected string $user {get => 'https://discord.com/api/users/@me'; }

    /** @param array<string,mixed> $data
     * @return array<string,mixed> */
    protected function profile(array $data, string $id, ?string $email): array
    {

        $handle = self::text($data['username'] ?? null);
        $name = self::text($data['global_name'] ?? null) ?? $handle;
        $hash = self::text($data['avatar'] ?? null);
        $avatar = $hash === null ? null : 'https://cdn.discordapp.com/avatars/'.rawurlencode($id).'/'.rawurlencode($hash).'.png';

        return compact('name', 'avatar') + ['username' => ($handle ?? $id).'@discord', 'emailVerified' => $email !== null && ($data['verified'] ?? null) === true];
    }
}
