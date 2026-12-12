<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\Factory;
use InvalidArgumentException;

abstract readonly class GitHost
{
    /** @param array<string,string> $auth */
    public function __construct(private Factory $http, public string $id, public string $label, public string $defaultHost, public array $auth, public ?string $basicAuthUsername) {}

    public function apiBaseForHost(string $host): string
    {
        if (! preg_match('/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/D', $host)) {
            throw new InvalidArgumentException('Invalid git provider host: '.json_encode($host, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
        }
        if ($this->id === 'github' && $host === 'github.com') {
            return 'https://api.github.com';
        }

        return 'https://'.$host.'/api'.match ($this->id) {
            'github' => '/v3','gitlab' => '/v4','gitea' => '/v1',default => ''
        };
    }

    /** @return array<string,string> */
    public function apiHeaders(#[\SensitiveParameter] ?string $token): array
    {
        $headers = ['user-agent' => 'molecule-dev'];
        if ($this->id !== 'gitlab') {
            $headers['accept'] = $this->id === 'github' ? 'application/vnd.github+json' : 'application/json';
        }
        if ($token !== null && $token !== '') {
            $headers['authorization'] = ($this->id === 'gitea' ? 'token ' : 'Bearer ').$token;
        }

        return $headers;
    }

    /** @param array<string,mixed> $row
     * @return array<string,mixed>|null */
    private function normalize(array $row, string $host): ?array
    {
        $date = $row['updated_at'] ?? null;
        $private = is_bool($row['private'] ?? null) ? $row['private'] : null;
        $size = $row['size'] ?? null;
        $kb = is_float($size) || is_int($size) ? $size : null;
        if ($this->id === 'gitlab' || $this->id === 'smolforge') {
            $private = is_string($row['visibility'] ?? null) ? $row['visibility'] !== 'public' : null;
        }
        if ($this->id === 'gitlab') {
            $name = $row['path_with_namespace'] ?? null;
            $url = $row['http_url_to_repo'] ?? null;
            $bytes = $row['statistics']['repository_size'] ?? null;
            $kb = is_int($bytes) || is_float($bytes) ? (int) floor(0.5 + $bytes / 1024) : null;
            $date = $row['last_activity_at'] ?? null;
        } elseif ($this->id === 'smolforge') {
            if (empty($row['owner']['username']) || empty($row['name'])) {
                return null;
            }
            $name = $row['owner']['username'].'/'.$row['name'];
            $url = "https://$host/$name.git";
            $date ??= $row['created_at'] ?? null;
            $kb = null;
        } else {
            $name = $row['full_name'] ?? null;
            $url = $row['clone_url'] ?? null;
            if ($this->id === 'github') {
                $date = $row['pushed_at'] ?? null;
            }
        }
        if (! $name || ! $url) {
            return null;
        }

        return ['fullName' => $name, 'url' => $url, 'private' => $private, 'defaultBranch' => $row['default_branch'] ?? null, 'sizeKb' => $kb, 'updatedAt' => $date, 'description' => $row['description'] ?? null];
    }

    /** @param array{host:string,page:int,perPage:int,token:?string} $input
     * @return list<array<string,mixed>> */
    public function listRepositories(#[\SensitiveParameter] array $input): array
    {
        $host = $input['host'];
        $page = $input['page'];
        $n = $input['perPage'];
        $url = $this->apiBaseForHost($host).match ($this->id) {
            'github' => "/user/repos?sort=pushed&per_page=$n&page=$page&affiliation=owner,collaborator,organization_member",
            'gitlab' => "/projects?membership=true&order_by=last_activity_at&sort=desc&per_page=$n&page=$page&statistics=true",
            'gitea' => "/user/repos?limit=$n&page=$page",
            default => "/repos?per_page=$n&page=$page",
        };
        $data = $this->http->withoutRedirecting()->timeout(15)->withHeaders($this->apiHeaders($input['token']))->get($url)->throw()->json();
        $rows = $this->id === 'smolforge' ? ($data['repositories'] ?? []) : ($data ?? []);
        $result = [];
        foreach ($rows as $row) {
            if ($repo = $this->normalize($row, $host)) {
                $result[] = $repo;
            }
        }

        return $result;
    }

    /** @param array{host:string,path:string,token:?string} $input
     * @return array<string,mixed>|null */
    public function getRepository(#[\SensitiveParameter] array $input): ?array
    {
        $host = $input['host'];
        $path = strtr(rawurlencode($input['path']), ['%21' => '!', '%2A' => '*', '%27' => "'", '%28' => '(', '%29' => ')']);
        $url = $this->apiBaseForHost($host).($this->id === 'gitlab' ? '/projects/'.$path.'?statistics=true' : '/repos/'.str_replace('%2F', '/', $path));
        $response = $this->http->withoutRedirecting()->timeout(15)->withHeaders($this->apiHeaders($input['token']))->get($url);
        if ($response->status() === 404) {
            return null;
        }
        $data = $response->throw()->json();
        if ($this->id === 'smolforge') {
            $data = $data['repository'] ?? $data;
        }

        return $data ? $this->normalize($data, $host) : null;
    }
}
