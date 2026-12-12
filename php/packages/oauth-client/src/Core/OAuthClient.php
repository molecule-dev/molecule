<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class OAuthClient extends Service
{
    protected function category(): string
    {
        return 'oauth-client';
    }

    protected function missing(): string
    {
        return "OAuth client provider not configured. Bond one first using bond('oauth-client', provider).";
    }

    public function getAuthorizationUrl(mixed $config, mixed $options = null): mixed
    {
        return $this->forward('getAuthorizationUrl', $config, $options);
    }

    public function getToken(mixed $config, mixed $code, mixed $options = null): mixed
    {
        return $this->forward('getToken', $config, $code, $options);
    }

    public function refreshToken(mixed $config, mixed $token): mixed
    {
        return $this->forward('refreshToken', $config, $token);
    }

    public function request(mixed $tokens, mixed $url, mixed $options = null): mixed
    {
        return $this->forward('request', $tokens, $url, $options);
    }

    public function revokeToken(mixed $config, mixed $token): mixed
    {
        return $this->forward('revokeToken', $config, $token);
    }
}
