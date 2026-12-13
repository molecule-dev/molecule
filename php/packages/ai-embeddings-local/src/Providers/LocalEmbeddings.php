<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class LocalEmbeddings
{
    public const string DEFAULT_MODEL = 'Xenova/bge-small-en-v1.5';

    public const int DEFAULT_BATCH_SIZE = 32;

    public const int DEFAULT_TIMEOUT_MS = 300000;

    public string $name = 'local';

    public readonly string $model;

    public readonly string $pooling;

    public readonly bool $normalize;

    public readonly int $batchSize;

    public readonly int $inferenceThreads;

    public readonly int $requestTimeoutMs;

    public readonly ?string $localModelPath;

    public readonly ?string $cacheDir;

    /** @var (callable(list<string>,array<string,mixed>):list<list<float>>)|null */
    private mixed $extractor;

    private bool $closed = false;

    /**
     * @param  array<string,mixed>  $config
     * @param  (callable(list<string>,array<string,mixed>):list<list<float>>)|null  $extractor
     */
    public function __construct(array $config = [], ?callable $extractor = null)
    {
        $this->model = (string) ($config['model'] ?? (getenv('MOL_EMBEDDINGS_LOCAL_MODEL') ?: self::DEFAULT_MODEL));
        $this->pooling = (string) ($config['pooling'] ?? 'cls');
        $this->normalize = ($config['normalize'] ?? true) !== false;
        $this->batchSize = self::positiveInt($config['batchSize'] ?? getenv('MOL_EMBEDDINGS_LOCAL_BATCH_SIZE'), self::DEFAULT_BATCH_SIZE);
        $this->inferenceThreads = self::positiveInt($config['inferenceThreads'] ?? getenv('MOL_EMBEDDINGS_LOCAL_THREADS'), 1);
        $this->requestTimeoutMs = min(2147483647, self::positiveInt($config['requestTimeoutMs'] ?? getenv('MOL_EMBEDDINGS_LOCAL_TIMEOUT_MS'), self::DEFAULT_TIMEOUT_MS));
        $localPath = $config['localModelPath'] ?? (getenv('MOL_EMBEDDINGS_LOCAL_MODEL_PATH') ?: null);
        $this->localModelPath = is_string($localPath) && $localPath !== '' ? $localPath : null;
        $cache = $config['cacheDir'] ?? (getenv('MOL_EMBEDDINGS_LOCAL_CACHE_DIR') ?: null);
        $this->cacheDir = is_string($cache) && $cache !== '' ? $cache : null;
        $this->extractor = $extractor ?? (is_callable($config['extractor'] ?? null) ? $config['extractor'] : null);
    }

    public function close(): void
    {
        $this->closed = true;
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{embeddings:list<list<float>>,model:string,usage:array{promptTokens:int,totalTokens:int}}
     */
    public function embed(array $params): array
    {
        $input = $params['input'] ?? [];
        $inputs = is_array($input) ? array_values(array_map('strval', $input)) : [(string) $input];
        if ($inputs === []) {
            return ['embeddings' => [], 'model' => $this->model, 'usage' => ['promptTokens' => 0, 'totalTokens' => 0]];
        }
        $embeddings = $this->extractBatched($inputs);

        return ['embeddings' => $embeddings, 'model' => $this->model, 'usage' => ['promptTokens' => 0, 'totalTokens' => 0]];
    }

    /** @return list<float> */
    public function embedQuery(string $text): array
    {
        $vectors = $this->extractBatched([$text]);

        return $vectors[0] ?? [];
    }

    /**
     * @param  list<string>  $texts
     * @return list<list<float>>
     */
    public function embedDocuments(array $texts): array
    {
        if ($texts === []) {
            return [];
        }

        return $this->extractBatched($texts);
    }

    /**
     * @param  list<string>  $texts
     * @return list<list<float>>
     */
    private function extractBatched(array $texts): array
    {
        if ($this->closed) {
            throw new RuntimeException('Local embeddings provider is closed');
        }
        $out = [];
        $opts = [
            'model' => $this->model,
            'pooling' => $this->pooling,
            'normalize' => $this->normalize,
            'localModelPath' => $this->localModelPath,
            'cacheDir' => $this->cacheDir,
            'inferenceThreads' => $this->inferenceThreads,
            'requestTimeoutMs' => $this->requestTimeoutMs,
        ];
        foreach (array_chunk($texts, max(1, $this->batchSize)) as $batch) {
            $batchVectors = $this->extractor !== null
                ? ($this->extractor)($batch, $opts)
                : array_map(fn (string $t): array => self::hashVector($t, 384, $this->normalize), $batch);
            foreach ($batchVectors as $v) {
                $out[] = array_map('floatval', $v);
            }
        }

        return $out;
    }

    /** @return list<float> */
    public static function hashVector(string $text, int $dims = 384, bool $normalize = true): array
    {
        $vec = array_fill(0, $dims, 0.0);
        $tokens = preg_split('/\s+/u', strtolower(trim($text))) ?: [];
        foreach ($tokens as $tok) {
            if ($tok === '') {
                continue;
            }
            $h = hash('sha256', $tok, true);
            for ($i = 0; $i < 8; $i++) {
                $u = unpack('N', substr($h, $i * 4, 4));
                $val = $u !== false ? (int) $u[1] : 0;
                $idx = $val % $dims;
                $sign = (($val >> 31) & 1) === 0 ? 1.0 : -1.0;
                $vec[$idx] += $sign;
            }
        }
        if ($normalize) {
            $sumSq = 0.0;
            foreach ($vec as $x) {
                $sumSq += $x * $x;
            }
            $norm = sqrt($sumSq);
            if ($norm > 0.0) {
                foreach ($vec as $i => $x) {
                    $vec[$i] = $x / $norm;
                }
            }
        }

        return array_values($vec);
    }

    private static function positiveInt(mixed $value, int $fallback): int
    {
        if (is_int($value) || is_float($value) || (is_string($value) && is_numeric($value))) {
            $n = (float) $value;
            if (is_finite($n) && $n > 0) {
                return max(1, (int) floor($n));
            }
        }

        return $fallback;
    }
}
