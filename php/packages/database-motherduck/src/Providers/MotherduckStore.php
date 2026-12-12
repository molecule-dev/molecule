<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\ConfigurationError;
use Molecule\Core\DataStore;

final class MotherduckStore implements DataStore
{
    public const string DEFAULT_TOKEN_ENV = 'MOTHERDUCK_TOKEN';

    public const string DEFAULT_CONNECTION_STRING = 'md:';

    /** @var array<string,array{support:string,note:string}> */
    public const array SQL_CAPABILITIES = DuckdbStore::SQL_CAPABILITIES;

    /** @var array<string,mixed> */
    private array $config;

    private ?DuckdbStore $inner = null;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [])
    {
        $this->config = $config;
    }

    /** @param array<string,mixed> $config */
    public static function chooseConnectionString(array $config = []): string
    {
        if (is_string($config['connectionString'] ?? null) && $config['connectionString'] !== '') {
            return $config['connectionString'];
        }
        $env = $_ENV['MOTHERDUCK_DATABASE'] ?? getenv('MOTHERDUCK_DATABASE');

        return is_string($env) && $env !== '' ? $env : self::DEFAULT_CONNECTION_STRING;
    }

    /** @param array<string,mixed> $config */
    public static function resolveToken(array $config = []): ?string
    {
        if (is_string($config['token'] ?? null) && $config['token'] !== '') {
            return $config['token'];
        }
        $envKey = is_string($config['tokenEnv'] ?? null) && $config['tokenEnv'] !== ''
            ? $config['tokenEnv']
            : self::DEFAULT_TOKEN_ENV;
        $v = $_ENV[$envKey] ?? getenv($envKey);

        return is_string($v) && $v !== '' ? $v : null;
    }

    /**
     * @param  list<mixed>  $values
     * @return array{rows:list<array<string,mixed>>,rowCount:?int}
     */
    public function query(string $sql, array $values = []): array
    {
        return $this->store()->query($sql, $values);
    }

    public function connect(): DuckdbStore
    {
        return $this->store()->connect();
    }

    /**
     * @template T
     *
     * @param  callable(DuckdbStore):T  $work
     * @return T
     */
    public function transaction(callable $work): mixed
    {
        return $this->store()->transaction($work);
    }

    public function end(): void
    {
        $this->inner?->end();
    }

    /** @return array{total:int,idle:int,waiting:int} */
    public function stats(): array
    {
        return ['total' => 1, 'idle' => 1, 'waiting' => 0];
    }

    public function findById(string $table, string|int $id): ?array
    {
        return $this->store()->findById($table, $id);
    }

    public function findOne(string $table, array $where): ?array
    {
        return $this->store()->findOne($table, $where);
    }

    public function findMany(string $table, array $options = []): array
    {
        return $this->store()->findMany($table, $options);
    }

    public function count(string $table, array $where = []): int
    {
        return $this->store()->count($table, $where);
    }

    public function create(string $table, array $data): array
    {
        return $this->store()->create($table, $data);
    }

    public function updateById(string $table, string|int $id, array $data): array
    {
        return $this->store()->updateById($table, $id, $data);
    }

    public function updateMany(string $table, array $where, array $data): array
    {
        return $this->store()->updateMany($table, $where, $data);
    }

    public function deleteById(string $table, string|int $id): array
    {
        return $this->store()->deleteById($table, $id);
    }

    public function deleteMany(string $table, array $where): array
    {
        return $this->store()->deleteMany($table, $where);
    }

    private function store(): DuckdbStore
    {
        if ($this->inner !== null) {
            return $this->inner;
        }
        $token = self::resolveToken($this->config);
        $lowerEnv = $_ENV['motherduck_token'] ?? getenv('motherduck_token');
        if ($token === null && (! is_string($lowerEnv) || $lowerEnv === '')) {
            throw new ConfigurationError('MOTHERDUCK_TOKEN is not set — the MotherDuck database is disabled.');
        }
        $connStr = self::chooseConnectionString($this->config);
        $this->inner = new DuckdbStore(array_merge($this->config, ['path' => $connStr]), 'MotherDuck');

        return $this->inner;
    }
}
