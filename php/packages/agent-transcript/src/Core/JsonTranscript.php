<?php

declare(strict_types=1);

namespace Molecule\Core;

abstract class JsonTranscript extends ChatTranscript
{
    abstract protected function accepts(\stdClass $data): bool;

    abstract protected function failure(string $file): string;

    /** @return array<string,mixed> */
    abstract protected function session(\stdClass $data): array;

    private function parse(string $text): ?\stdClass
    {
        $raw = json_decode($text);

        return $raw instanceof \stdClass && $this->accepts($raw) ? $raw : null;
    }

    public function detect(array $input): bool
    {
        return $this->parse($input['text']) !== null;
    }

    public function read(array $input): array
    {
        $file = ($input['fileName'] ?? '') !== '' ? ' ('.$input['fileName'].')' : '';
        $data = $this->parse($input['text']) ?? throw new \RuntimeException($this->failure($file));
        $session = $this->session($data);
        $models = [];
        foreach ($session['turns'] as $turn) {
            if (! empty($turn['model'])) {
                $models[$turn['model']] = $turn['model'];
            }
        }
        if (count($models) === 1) {
            $session['model'] = reset($models);
        }

        return $session + ['format' => $this->format, 'harness' => $this->label];
    }
}
