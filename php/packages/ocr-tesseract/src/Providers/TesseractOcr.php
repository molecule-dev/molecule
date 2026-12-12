<?php

declare(strict_types=1);

namespace Molecule\Providers;

use InvalidArgumentException;
use RuntimeException;
use Symfony\Component\Process\Process;

final class TesseractOcr
{
    public readonly string $name;

    private const string LANGUAGE_PATTERN = '/^[A-Za-z0-9_]+([+-][A-Za-z0-9_]+)*$/';

    /** @var array<string,array{recognize:callable(string):array{text?:string,confidence?:int|float|null},terminate?:callable():void}> */
    private array $workers = [];

    /**
     * @param  array{language?:string,langPath?:string,cachePath?:string,gzip?:bool,binary?:string,workerFactory?:callable(string,array<string,mixed>):array{recognize:callable(string):array{text?:string,confidence?:int|float|null},terminate?:callable():void}}  $config
     * @param  (callable(string,string,array<string,mixed>):array{text?:string,confidence?:int|float|null})|null  $runner
     */
    public function __construct(
        private readonly array $config = [],
        private $runner = null,
    ) {
        $this->name = 'tesseract';
    }

    public static function validateLanguage(string $language): string
    {
        if (preg_match(self::LANGUAGE_PATTERN, $language) !== 1) {
            throw new InvalidArgumentException(
                'Invalid Tesseract language code: '
                .json_encode($language, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)
                .'. Use traineddata code(s) like "eng", "eng+deu" or "chi_sim" — '
                .'letters, digits and underscores joined by "+" or "-", without path separators.'
            );
        }

        return $language;
    }

    /**
     * @param  array{mimeType:string,data:string}  $input
     * @param  array{language?:string}|null  $options
     * @return array{text:string,pages:list<array{pageNumber:int,text:string,confidence?:float}>}
     */
    public function recognize(array $input, ?array $options = null): array
    {
        $language = self::validateLanguage($options['language'] ?? $this->config['language'] ?? 'eng');

        if ($this->runner !== null) {
            $data = ($this->runner)($input['data'], $language, $this->config);
        } elseif (isset($this->config['workerFactory'])) {
            $worker = $this->worker($language, $this->config['workerFactory']);
            $data = ($worker['recognize'])($input['data']);
        } else {
            $data = $this->runCli($input['data'], $language);
        }

        $text = is_string($data['text'] ?? null) ? $data['text'] : '';
        $page = [
            'pageNumber' => 1,
            'text' => $text,
        ];
        if (isset($data['confidence'])) {
            $page['confidence'] = $data['confidence'] / 100;
        }

        return [
            'text' => $text,
            'pages' => [$page],
        ];
    }

    public function dispose(): void
    {
        $pending = $this->workers;
        $this->workers = [];
        foreach ($pending as $worker) {
            if (isset($worker['terminate'])) {
                try {
                    ($worker['terminate'])();
                } catch (\Throwable) {
                    // Intentional noop: dispose() must not fail if a worker already died.
                }
            }
        }
    }

    /**
     * @param  callable(string,array<string,mixed>):array{recognize:callable(string):array{text?:string,confidence?:int|float|null},terminate?:callable():void}  $factory
     * @return array{recognize:callable(string):array{text?:string,confidence?:int|float|null},terminate?:callable():void}
     */
    private function worker(string $language, callable $factory): array
    {
        if (isset($this->workers[$language])) {
            return $this->workers[$language];
        }

        $workerOpts = [];
        if (isset($this->config['langPath']) && $this->config['langPath'] !== '') {
            $workerOpts['langPath'] = $this->config['langPath'];
        }
        if (isset($this->config['cachePath']) && $this->config['cachePath'] !== '') {
            $workerOpts['cachePath'] = $this->config['cachePath'];
        }
        if (array_key_exists('gzip', $this->config)) {
            $workerOpts['gzip'] = $this->config['gzip'];
        }

        $created = $factory($language, $workerOpts);
        $this->workers[$language] = $created;

        return $created;
    }

    /** @return array{text:string,confidence?:float} */
    private function runCli(string $bytes, string $language): array
    {
        $binary = $this->config['binary'] ?? 'tesseract';
        $cmd = [$binary, 'stdin', 'stdout', '-l', $language, '--oem', '1'];
        if (isset($this->config['langPath']) && $this->config['langPath'] !== '') {
            $cmd[] = '--tessdata-dir';
            $cmd[] = $this->config['langPath'];
        }

        $process = new Process($cmd);
        $process->setInput($bytes);
        $process->run();

        if (! $process->isSuccessful()) {
            throw new RuntimeException('Tesseract OCR failed: '.trim($process->getErrorOutput() ?: $process->getOutput()));
        }

        return ['text' => $process->getOutput()];
    }
}
