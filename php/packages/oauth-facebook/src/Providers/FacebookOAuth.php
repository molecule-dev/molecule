<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\OAuthProvider;

final class FacebookOAuth extends OAuthProvider
{
    public string $serverName {get => 'facebook'; }

    protected string $label {get => 'Facebook'; }

    protected string $authorize {get => 'https://www.facebook.com/dialog/oauth'; }

    protected string $scope {get => 'email,public_profile'; }

    protected string $token {get => 'https://graph.facebook.com/oauth/access_token'; }

    protected string $user {get => 'https://graph.facebook.com/me?fields=id,name,email,picture.type(large)'; }

    /** @param array<string,mixed> $data
     * @return array<string,mixed> */
    protected function profile(array $data, string $id, ?string $email): array
    {

        $picture = $data['picture']['data'] ?? [];
        $avatar = ($picture['is_silhouette'] ?? null) === true ? null : self::text($picture['url'] ?? null);

        return ['username' => ($email ?? $id).'@facebook', 'name' => self::text($data['name'] ?? null), 'avatar' => $avatar, 'emailVerified' => false];
    }

    protected bool $pkce {get => false; }

    protected bool $grant {get => false; }

     /** @param array<string,mixed> $error */
     protected function rejected(array $error): bool
     {
         $code = $error['error'] ?? null;

         return parent::rejected($error) || (is_array($code) && ($code['type'] ?? null) === 'OAuthException' && ($code['code'] ?? null) === 100 && in_array($code['error_subcode'] ?? null, [36007, 36008, 36009], true));
     }
}
