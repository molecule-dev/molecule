<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\OAuthProvider;
use RuntimeException;

final class GitHubOAuth extends OAuthProvider
{
    public string $serverName {get => 'github'; }

    protected string $label {get => 'GitHub'; }

    protected string $authorize {get => 'https://github.com/login/oauth/authorize'; }

    protected string $scope {get => 'read:user user:email'; }

    protected string $token {get => 'https://github.com/login/oauth/access_token'; }

    protected string $user {get => 'https://api.github.com/user'; }

    protected bool $stateFirst {get => true; }

    protected bool $numericId {get => true; }

    protected bool $responseType {get => false; }

    protected function rejected(array $error): bool
    {
        return false;
    }

    protected function resolveEmail(?string $public, #[\SensitiveParameter] string $token): ?string
    {
        try {
            $entries = $this->requestJson($this->option('EMAILS_URL', 'https://api.github.com/user/emails'), ['authorization' => 'Bearer '.$token]);
            if (! $entries || ! array_is_list($entries)) {
                return $public;
            }
            $first = null;
            foreach ($entries as $entry) {
                if (! is_array($entry) || ($entry['verified'] ?? null) !== true) {
                    continue;
                }
                $candidate = self::text($entry['email'] ?? null);
                if ($candidate === null) {
                    continue;
                }
                if (($entry['primary'] ?? null) === true) {
                    return $candidate;
                }
                $first ??= $candidate;
            }

            return $first ?? $public;
        } catch (RuntimeException) {
            return $public;
        }
    }

    protected function profile(array $data, string $id, ?string $email): array
    {
        $username = (self::text($data['login'] ?? null) ?? $id).'@github';
        $name = self::text($data['name'] ?? null);
        $bio = self::text($data['bio'] ?? null);
        $avatar = self::text($data['avatar_url'] ?? null);
        $emailVerified = $email !== null;

        return compact('username', 'name', 'bio', 'avatar', 'emailVerified');
    }
}
