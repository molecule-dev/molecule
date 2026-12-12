<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\OAuthProvider;

final class TwitterOAuth extends OAuthProvider
{
    public string $serverName {get => 'twitter'; }

    protected string $label {get => 'Twitter'; }

    protected string $authorize {get => 'https://x.com/i/oauth2/authorize'; }

    protected string $scope {get => 'users.read tweet.read'; }

    protected string $token {get => 'https://api.twitter.com/2/oauth2/token'; }

    protected string $user {get => 'https://api.twitter.com/2/users/me'; }

    /** @param array<string,mixed> $data
     * @return array<string,mixed> */
    protected function profile(array $data, string $id, ?string $email): array
    {

        $photo = self::text($data['profile_image_url'] ?? null);

        return ['username' => (self::text($data['username'] ?? null) ?? $id).'@twitter', 'name' => self::text($data['name'] ?? null), 'bio' => self::text($data['description'] ?? null), 'avatar' => $photo !== null ? preg_replace('/_normal/', '_400x400', $photo, 1) : null, 'emailVerified' => false];
    }

    protected bool $basic {get => true; }

    protected bool $responseFirst {get => true; }

     /** @param array<string,mixed> $error */
     protected function rejected(array $error): bool
     {
         $code = $error['error'] ?? null;

         return parent::rejected($error) || ($code === 'invalid_request' && is_string($error['error_description'] ?? null) && stripos($error['error_description'], 'authorization code') !== false);
     }

    protected function userUrl(string $url): string
    {
        if (! preg_match('/[?&]user\.fields=/', $url)) {
            $url .= (str_contains($url, '?') ? '&' : '?').'user.fields=description%2Cprofile_image_url';
        }

        return $url;
    }

    /** @param array<string,mixed> $data
     * @return array<string,mixed> */
    protected function unwrap(array $data): array
    {
        return is_array($data['data'] ?? null) ? $data['data'] : [];
    }
}
