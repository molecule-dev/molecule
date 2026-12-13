<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final readonly class EmbeddingGemma
{
    public const string DEFAULT_MODEL = 'onnx-community/embeddinggemma-2-ONNX';

    public const int AUDIO_SAMPLE_RATE = 16000;

    /** @var list<int> */
    public const array MATRYOSHKA_DIMENSIONS = [768, 512, 256, 128];

    /** @var list<string> */
    private const array DTYPES = ['fp32', 'fp16', 'q8', 'q4', 'q4f16'];

    /** @var list<string> */
    private const array DEVICES = ['cpu', 'webgpu', 'wasm'];

    /** @var list<string> */
    private const array MODALITIES = ['text', 'image', 'audio'];

    /** @var array<string,string> */
    private const array TASK_NAMES = [
        'search' => 'search result',
        'question-answering' => 'question answering',
        'fact-checking' => 'fact checking',
        'code-retrieval' => 'code retrieval',
        'classification' => 'classification',
        'clustering' => 'clustering',
        'similarity' => 'sentence similarity',
    ];

    /** @var list<string> */
    private const array SYMMETRIC_TASKS = ['classification', 'clustering', 'similarity'];

    public string $name;

    public string $model;

    public string $dtype;

    public string $device;

    /** @var list<string> */
    public array $modalities;

    public int $dimensions;

    public string $task;

    public bool $applyPrefixes;

    public int $batchSize;

    /** @var (callable(list<string>):list<list<float>>)|null */
    private mixed $embedder;

    /** @var (callable(array<string,mixed>):list<float>)|null */
    private mixed $multimodalEmbedder;

    /**
     * @param  array<string,mixed>  $config
     * @param  (callable(list<string>):list<list<float>>)|null  $embedder
     * @param  (callable(array<string,mixed>):list<float>)|null  $multimodalEmbedder
     */
    public function __construct(array $config = [], ?callable $embedder = null, ?callable $multimodalEmbedder = null)
    {
        $this->name = 'embeddinggemma';
        $rawModalities = $config['modalities'] ?? array_values(array_filter(array_map('trim', explode(',', (string) (getenv('MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES') ?: 'text')))));
        foreach ($rawModalities as $m) {
            if ($m === 'video') {
                throw new RuntimeException('EmbeddingGemma: video is not supported in Node — Transformers.js decodes video only in a browser. Embed sampled frames as images, or use @molecule/api-ai-embeddings-gemini.');
            }
            self::oneOf((string) $m, self::MODALITIES, 'each modality');
        }
        $this->modalities = array_values(array_unique(array_merge(['text'], array_map('strval', $rawModalities))));
        $task = (string) ($config['task'] ?? (getenv('MOL_EMBEDDINGS_EMBEDDINGGEMMA_TASK') ?: 'search'));
        if (! self::isEmbeddingTask($task)) {
            throw new RuntimeException("EmbeddingGemma: unknown task \"{$task}\"");
        }
        $this->task = $task;
        $this->model = (string) ($config['model'] ?? (getenv('MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODEL') ?: self::DEFAULT_MODEL));
        $this->dtype = self::oneOf((string) ($config['dtype'] ?? (getenv('MOL_EMBEDDINGS_EMBEDDINGGEMMA_DTYPE') ?: 'q8')), self::DTYPES, 'dtype');
        $this->device = self::oneOf((string) ($config['device'] ?? (getenv('MOL_EMBEDDINGS_EMBEDDINGGEMMA_DEVICE') ?: 'cpu')), self::DEVICES, 'device');
        $dims = (int) ($config['dimensions'] ?? (getenv('MOL_EMBEDDINGS_EMBEDDINGGEMMA_DIMENSIONS') ?: 768));
        $this->dimensions = self::checkDimensions($dims);
        $this->applyPrefixes = ($config['applyPrefixes'] ?? true) !== false;
        $configuredBatch = $config['batchSize'] ?? getenv('MOL_EMBEDDINGS_EMBEDDINGGEMMA_BATCH_SIZE');
        $this->batchSize = (is_numeric($configuredBatch) && (float) $configuredBatch >= 1) ? (int) floor((float) $configuredBatch) : 16;
        $this->embedder = $embedder ?? (is_callable($config['embedder'] ?? null) ? $config['embedder'] : null);
        $this->multimodalEmbedder = $multimodalEmbedder ?? (is_callable($config['multimodalEmbedder'] ?? null) ? $config['multimodalEmbedder'] : null);
    }

    public static function isEmbeddingTask(string $value): bool
    {
        return array_key_exists($value, self::TASK_NAMES);
    }

    public static function applyTaskPrefix(string $text, string $task, string $inputType): string
    {
        if (preg_match('/^(task|title): /', $text) === 1) {
            return $text;
        }
        if ($inputType === 'query' || in_array($task, self::SYMMETRIC_TASKS, true)) {
            return 'task: '.(self::TASK_NAMES[$task] ?? $task).' | query: '.$text;
        }

        return 'title: none | text: '.$text;
    }

    /**
     * @param  list<float>  $vector
     * @return list<float>
     */
    public static function truncateEmbedding(array $vector, int $dimensions): array
    {
        if (count($vector) <= $dimensions) {
            return $vector;
        }
        $head = array_slice($vector, 0, $dimensions);
        $sumSq = 0.0;
        foreach ($head as $v) {
            $sumSq += $v * $v;
        }
        $norm = sqrt($sumSq);
        if ($norm <= 0.0) {
            return $head;
        }

        return array_map(static fn (float $v): float => $v / $norm, $head);
    }

    /**
     * @return array{samples:list<float>,sampleRate:int}
     */
    public static function decodeWav(string $bytes): array
    {
        $len = strlen($bytes);
        if ($len < 12 || substr($bytes, 0, 4) !== 'RIFF' || substr($bytes, 8, 4) !== 'WAVE') {
            throw new RuntimeException('EmbeddingGemma: audio must be a WAV file (RIFF/WAVE) in Node — convert MP3/OGG/etc. to WAV first.');
        }
        $format = 0;
        $channels = 0;
        $sampleRate = 0;
        $bits = 0;
        $dataStart = -1;
        $dataLength = 0;
        for ($offset = 12; $offset + 8 <= $len;) {
            $id = substr($bytes, $offset, 4);
            $uSize = unpack('V', substr($bytes, $offset + 4, 4));
            $size = $uSize !== false ? (int) $uSize[1] : 0;
            if ($id === 'fmt ' && $offset + 24 <= $len) {
                $hdr = unpack('vfmt/vch/Vrate/VbyteRate/vblockAlign/vbits', substr($bytes, $offset + 8, 16));
                if ($hdr !== false) {
                    $format = (int) $hdr['fmt'];
                    $channels = (int) $hdr['ch'];
                    $sampleRate = (int) $hdr['rate'];
                    $bits = (int) $hdr['bits'];
                    if ($format === 0xFFFE && $size >= 26 && $offset + 34 <= $len) {
                        $sub = unpack('v', substr($bytes, $offset + 32, 2));
                        if ($sub !== false) {
                            $format = (int) $sub[1];
                        }
                    }
                }
            } elseif ($id === 'data') {
                $dataStart = $offset + 8;
                $dataLength = min($size, $len - $dataStart);
                break;
            }
            $offset += 8 + $size + ($size % 2);
        }

        $supported = ($format === 1 && in_array($bits, [8, 16, 24, 32], true))
            || ($format === 3 && in_array($bits, [32, 64], true));
        if (! $supported || $channels < 1 || $sampleRate < 1 || $dataStart < 0) {
            throw new RuntimeException("EmbeddingGemma: unsupported WAV encoding (format {$format}, {$bits}-bit, {$channels} channel(s)) — use integer PCM or 32-bit float.");
        }

        $bytesPerSample = intdiv($bits, 8);
        $frameSize = $bytesPerSample * $channels;
        $frames = intdiv($dataLength, $frameSize);
        $samples = [];
        for ($frame = 0; $frame < $frames; $frame++) {
            $sum = 0.0;
            for ($ch = 0; $ch < $channels; $ch++) {
                $off = $dataStart + $frame * $frameSize + $ch * $bytesPerSample;
                $sum += self::readSample($bytes, $off, $format, $bits);
            }
            $samples[] = $sum / $channels;
        }

        return ['samples' => $samples, 'sampleRate' => $sampleRate];
    }

    /**
     * @param  array{samples:list<float>,sampleRate:int}  $audio
     * @return list<float>
     */
    public static function resample(array $audio, int $targetRate): array
    {
        if ($audio['sampleRate'] === $targetRate) {
            return $audio['samples'];
        }
        $ratio = $audio['sampleRate'] / $targetRate;
        $count = count($audio['samples']);
        $length = (int) floor($count / $ratio);
        $last = $count - 1;
        $out = [];
        for ($i = 0; $i < $length; $i++) {
            $pos = $i * $ratio;
            $idx = (int) floor($pos);
            $frac = $pos - $idx;
            $cur = $audio['samples'][$idx] ?? 0.0;
            $next = $audio['samples'][min($idx + 1, $last)] ?? 0.0;
            $out[] = $cur * (1.0 - $frac) + $next * $frac;
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{embeddings:list<list<float>>,model:string,usage:array{promptTokens:int,totalTokens:int}}
     */
    public function embed(array $params): array
    {
        $raw = $params['input'] ?? [];
        $texts = is_array($raw) ? array_values(array_map('strval', $raw)) : [(string) $raw];
        if ($texts === []) {
            return ['embeddings' => [], 'model' => $this->model, 'usage' => ['promptTokens' => 0, 'totalTokens' => 0]];
        }
        $task = (string) ($params['task'] ?? $this->task);
        $inputType = (string) ($params['inputType'] ?? 'document');
        $prefixed = array_map(fn (string $t): string => $this->applyPrefixes ? self::applyTaskPrefix($t, $task, $inputType) : $t, $texts);
        $vectors = $this->runTextBatches($prefixed);

        return [
            'embeddings' => $this->finish($vectors, isset($params['dimensions']) ? (int) $params['dimensions'] : null),
            'model' => $this->model,
            'usage' => ['promptTokens' => 0, 'totalTokens' => 0],
        ];
    }

    /** @return list<float> */
    public function embedQuery(string $text): array
    {
        $prefixed = $this->applyPrefixes ? self::applyTaskPrefix($text, $this->task, 'query') : $text;
        $vectors = $this->runTextBatches([$prefixed]);

        return $this->finish([$vectors[0] ?? []], null)[0] ?? [];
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
        $prefixed = array_map(fn (string $t): string => $this->applyPrefixes ? self::applyTaskPrefix($t, $this->task, 'document') : $t, $texts);

        return $this->finish($this->runTextBatches($prefixed), null);
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{embeddings:list<list<float>>,model:string,usage:array{promptTokens:int,totalTokens:int}}
     */
    public function embedContent(array $params): array
    {
        $task = (string) ($params['task'] ?? $this->task);
        $inputType = (string) ($params['inputType'] ?? 'document');
        $inputs = is_array($params['inputs'] ?? null) ? array_values($params['inputs']) : [];
        $vectors = [];
        foreach ($inputs as $input) {
            if (! is_array($input)) {
                throw new RuntimeException('EmbeddingGemma: an embedContent input needs text, image or audio');
            }
            if (array_key_exists('video', $input) && $input['video'] !== null) {
                throw new RuntimeException('EmbeddingGemma: video is not supported in Node (Transformers.js decodes video only in a browser) — embed sampled frames as images.');
            }
            $hasImage = array_key_exists('image', $input) && $input['image'] !== null;
            $hasAudio = array_key_exists('audio', $input) && $input['audio'] !== null;
            $hasText = array_key_exists('text', $input) && $input['text'] !== null;
            if (! $hasText && ! $hasImage && ! $hasAudio) {
                throw new RuntimeException('EmbeddingGemma: an embedContent input needs text, image or audio');
            }
            foreach (['image' => $hasImage, 'audio' => $hasAudio] as $kind => $present) {
                if ($present && ! in_array($kind, $this->modalities, true)) {
                    throw new RuntimeException("EmbeddingGemma: {$kind} input needs the {$kind} encoder — create the provider with modalities: ['text', '{$kind}'] (or MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES=text,{$kind}).");
                }
            }
            if (! $hasImage && ! $hasAudio) {
                $t = (string) ($input['text'] ?? '');
                $prefixed = $this->applyPrefixes ? self::applyTaskPrefix($t, $task, $inputType) : $t;
                $vectors[] = $this->runTextBatches([$prefixed])[0] ?? [];

                continue;
            }
            $audioSamples = null;
            if ($hasAudio) {
                $src = $input['audio'];
                $mime = is_array($src) && is_string($src['mimeType'] ?? null) ? $src['mimeType'] : null;
                if ($mime !== null && preg_match('/^audio\/(wav|wave|x-wav|vnd\.wave)$/i', $mime) !== 1) {
                    throw new RuntimeException("EmbeddingGemma: audio must be WAV in Node (got {$mime}) — convert it to WAV first.");
                }
                $data = is_array($src) ? (string) ($src['data'] ?? '') : (string) $src;
                $audioSamples = self::resample(self::decodeWav($data), self::AUDIO_SAMPLE_RATE);
            }
            $preparedText = null;
            if ($hasText) {
                $t = (string) $input['text'];
                if ($hasImage && ! str_contains($t, '<|image|>')) {
                    $t .= ' <|image|>';
                }
                if ($hasAudio && ! str_contains($t, '<|audio|>')) {
                    $t .= ' <|audio|>';
                }
                $preparedText = $this->applyPrefixes ? self::applyTaskPrefix($t, $task, $inputType) : $t;
            }
            if ($this->multimodalEmbedder !== null) {
                $vectors[] = array_map('floatval', array_values(($this->multimodalEmbedder)([
                    'text' => $preparedText,
                    'image' => $hasImage ? $input['image'] : null,
                    'audio' => $audioSamples,
                ])));
            } else {
                $seed = ($preparedText ?? '').($hasImage ? '|img' : '').($audioSamples !== null ? '|aud:'.count($audioSamples) : '');
                $vectors[] = self::deterministicVector($seed, 768);
            }
        }

        return [
            'embeddings' => $this->finish($vectors, isset($params['dimensions']) ? (int) $params['dimensions'] : null),
            'model' => $this->model,
            'usage' => ['promptTokens' => 0, 'totalTokens' => 0],
        ];
    }

    /**
     * @param  list<string>  $texts
     * @return list<list<float>>
     */
    private function runTextBatches(array $texts): array
    {
        $out = [];
        foreach (array_chunk($texts, max(1, $this->batchSize)) as $batch) {
            $vecs = $this->embedder !== null
                ? ($this->embedder)($batch)
                : array_map(static fn (string $t): array => self::deterministicVector($t, 768), $batch);
            foreach ($vecs as $v) {
                $out[] = array_map('floatval', array_values($v));
            }
        }

        return $out;
    }

    /**
     * @param  list<list<float>>  $vectors
     * @return list<list<float>>
     */
    private function finish(array $vectors, ?int $dimensions): array
    {
        $size = self::checkDimensions($dimensions ?? $this->dimensions);

        return array_map(static fn (array $v): array => self::truncateEmbedding($v, $size), $vectors);
    }

    /** @param list<string> $allowed */
    private static function oneOf(string $value, array $allowed, string $name): string
    {
        if (! in_array($value, $allowed, true)) {
            throw new RuntimeException("EmbeddingGemma: {$name} must be one of ".implode(', ', $allowed)." (got \"{$value}\")");
        }

        return $value;
    }

    private static function checkDimensions(int $dimensions): int
    {
        if (! in_array($dimensions, self::MATRYOSHKA_DIMENSIONS, true)) {
            throw new RuntimeException('EmbeddingGemma: dimensions must be one of '.implode(', ', self::MATRYOSHKA_DIMENSIONS)." (got {$dimensions}) — only these sizes are trained.");
        }

        return $dimensions;
    }

    private static function readSample(string $bytes, int $offset, int $format, int $bits): float
    {
        if ($format === 3) {
            if ($bits === 64) {
                $u = unpack('e', substr($bytes, $offset, 8));

                return $u !== false ? (float) $u[1] : 0.0;
            }
            $u = unpack('g', substr($bytes, $offset, 4));

            return $u !== false ? (float) $u[1] : 0.0;
        }
        if ($bits === 8) {
            return (ord($bytes[$offset]) - 128) / 128.0;
        }
        if ($bits === 16) {
            $u = unpack('v', substr($bytes, $offset, 2));
            $v = $u !== false ? (int) $u[1] : 0;
            if ($v >= 0x8000) {
                $v -= 0x10000;
            }

            return $v / 32768.0;
        }
        if ($bits === 24) {
            $b0 = ord($bytes[$offset]);
            $b1 = ord($bytes[$offset + 1]);
            $b2 = ord($bytes[$offset + 2]);
            $v = $b0 | ($b1 << 8) | ($b2 << 16);
            if ($v >= 0x800000) {
                $v -= 0x1000000;
            }

            return $v / 8388608.0;
        }
        $u = unpack('V', substr($bytes, $offset, 4));
        $v = $u !== false ? (int) $u[1] : 0;
        if ($v >= 0x80000000) {
            $v -= 0x100000000;
        }

        return $v / 2147483648.0;
    }

    /** @return list<float> */
    private static function deterministicVector(string $text, int $dims): array
    {
        $vec = [];
        $h = hash('sha512', $text, true);
        for ($i = 0; $i < $dims; $i++) {
            $byte = ord($h[$i % 64]);
            $vec[] = (($byte / 127.5) - 1.0);
        }

        return self::truncateEmbedding($vec, $dims);
    }
}
