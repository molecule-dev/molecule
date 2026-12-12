<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\OAuthProvider;

final class SlackOAuth extends OAuthProvider
{
    public string $serverName {get => 'slack'; }

    protected string $label {get => 'Slack'; }

    protected string $authorize {get => 'https://slack.com/openid/connect/authorize'; }

    protected string $scope {get => 'openid profile email'; }

    protected string $token {get => 'https://slack.com/api/openid.connect.token'; }

    protected string $user {get => 'https://slack.com/api/openid.connect.userInfo'; }

    /** @param array<string,mixed> $data
     * @return array<string,mixed> */
    protected function profile(array $data, string $id, ?string $email): array
    {

        $name = self::text($data['name'] ?? null);
        $parts = [self::text($data['given_name'] ?? null), self::text($data['family_name'] ?? null)];
        $avatar = self::text($data['picture'] ?? null);
        $emailVerified = $email !== null && ($data['email_verified'] ?? null) === true;

        if (trim($name ?? '') === '') {
            $name = self::text(implode(' ', array_filter($parts, static fn ($part) => trim($part ?? '') !== '')));
        }
        $avatar ??= self::text($data['https://slack.com/user_image_512'] ?? null) ?? self::text($data['https://slack.com/user_image_192'] ?? null);
        $username = ($email ?? $name ?? $id).'@slack';

        return compact('name', 'avatar', 'emailVerified', 'username');
    }

    protected bool $subject {get => true; }

     /** @param array<string,mixed> $error */
     protected function rejected(array $error): bool
     {
         $code = $error['error'] ?? null;

         return parent::rejected($error) || (in_array($code, ['invalid_code', 'code_already_used'], true));
     }

    /** @param array<string,mixed> $result */
    protected function accessToken(array $result): mixed
    {
        if (($result['ok'] ?? null) === false) {
            $err = $result['error'] ?? null;
            if (in_array($err, ['invalid_client', 'invalid_client_id', 'bad_client_secret'], true)) {
                throw new \RuntimeException("Slack OAuth configuration rejected: $err");
            }

            return null;
        }

        return parent::accessToken($result);
    }

    /** @param array<string,mixed> $data
     * @return array<string,mixed> */
    protected function unwrap(array $data): array
    {
        if (($data['ok'] ?? null) === false) {
            throw new \RuntimeException('Slack userInfo request was rejected');
        }

        return $data;
    }
}
