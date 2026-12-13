<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\ChatTranscript;

final class AiderTranscript extends ChatTranscript
{
    public string $format {get => 'aider'; }

    public string $label {get => 'Aider'; }

    private const START = '/^# aider chat started at (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\s*$/m';

    public function detect(array $input): bool
    {
        return preg_match(self::START, $input['text']) === 1;
    }

    /** @param list<string> $applied
     * @return list<array{path:string,kind:string,text:string,complete:bool}> */
    private static function writes(string $reply, array $applied): array
    {
        $lines = self::lines($reply);
        $blocks = [];
        $out = [];
        $n = count($lines);
        for ($i = 0; $i < $n; $i++) {
            if (trim($lines[$i]) !== '<<<<<<< SEARCH') {
                continue;
            }
            $file = '';
            for ($j = $i - 1; $j >= max(0, $i - 3); $j--) {
                $line = trim($lines[$j]);
                if ($line === '' || str_starts_with($line, '```')) {
                    continue;
                }
                $file = rtrim(ltrim($line, "*`# \t"), "*`: \t");
                break;
            }
            $search = [];
            $replacement = [];
            for ($i++; $i < $n && trim($lines[$i]) !== '======='; $i++) {
                $search[] = $lines[$i];
            }
            for ($i++; $i < $n && trim($lines[$i]) !== '>>>>>>> REPLACE'; $i++) {
                $replacement[] = $lines[$i];
            }
            if ($file !== '') {
                $blocks[] = [$file, trim(implode("\n", $search)) !== '' ? 'edit' : 'create', implode("\n", $replacement)];
            }
        }
        foreach ($applied as $path) {
            $found = false;
            foreach ($blocks as [$file,$kind,$text]) {
                if ($file === $path || str_ends_with($file, '/'.$path) || str_ends_with($path, '/'.$file)) {
                    $out[] = ['path' => $path, 'kind' => $kind, 'text' => $text, 'complete' => true];
                    $found = true;
                }
            }
            if ($found) {
                continue;
            }
            for ($i = 0; $i < $n - 1; $i++) {
                if (trim($lines[$i]) !== $path || ! preg_match('/^(`{3,})/', trim($lines[$i + 1]), $m)) {
                    continue;
                }
                $body = [];
                for ($j = $i + 2; $j < $n && trim($lines[$j]) !== $m[1]; $j++) {
                    $body[] = $lines[$j];
                }
                $out[] = ['path' => $path, 'kind' => 'create', 'text' => implode("\n", $body), 'complete' => true];

                continue 2;
            }
            $out[] = ['path' => $path, 'kind' => 'edit', 'text' => '', 'complete' => false];
        }

        return $out;
    }

    public function read(array $input): array
    {
        if (! $this->detect($input)) {
            $file = ($input['fileName'] ?? '') !== '' ? ' ('.$input['fileName'].')' : '';
            throw new \RuntimeException('Not an Aider transcript'.$file.': expected a .aider.chat.history.md file.');
        }
        $blocks = [];
        $startedAt = null;
        foreach (self::lines($input['text']) as $line) {
            if (preg_match(self::START, $line, $header)) {
                $startedAt ??= $header[1].'T'.$header[2];
                $blocks[] = ['start', []];

                continue;
            }
            if ($startedAt === null) {
                continue;
            }
            if (preg_match('/^#### (.*?) {2}$/D', $line, $m)) {
                $role = 'user';
                $line = $m[1];
            } elseif (preg_match('/^>(?: (.*?))? {2}$/D', $line, $m)) {
                $role = 'tool';
                $line = $m[1] ?? '';
            } else {
                $role = 'assistant';
            }
            $last = array_key_last($blocks);
            if ($last !== null && $blocks[$last][0] === $role) {
                $blocks[$last][1][] = $line;
            } else {
                $blocks[] = [$role, [$line]];
            }
        }
        $turns = [];
        $assistant = null;
        $model = null;
        $models = [];
        $applied = [];
        foreach ($blocks as [$role,$lines]) {
            $text = trim(implode("\n", $lines));
            if ($role === 'start') {
                $assistant = null;
            } elseif ($role === 'tool') {
                foreach ($lines as $l) {
                    if (preg_match('/^(?:Main model|Model): (\S+) with /', $l, $m)) {
                        $model = $m[1];
                        $models[$model] = $model;
                    }
                    if ($assistant !== null && preg_match('/^Applied edit to (.+)$/', $l, $m)) {
                        $applied[$assistant][] = trim($m[1]);
                    }
                }
            } elseif ($text !== '') {
                if ($role === 'user') {
                    if ($text === '<blank>' || str_starts_with($text, '/')) {
                        continue;
                    }
                    $assistant = null;
                    $turns[] = ['role' => 'user', 'text' => $text, 'files' => []];
                } elseif ($assistant === null) {
                    $assistant = count($turns);
                    $turns[] = ['role' => 'assistant', 'text' => $text, 'files' => []];
                    if ($model !== null) {
                        $turns[$assistant]['model'] = $model;
                    }
                } else {
                    $turns[$assistant]['text'] .= "\n\n".$text;
                }
            }
        }
        foreach ($applied as $idx => $paths) {
            $turns[$idx]['files'] = self::writes($turns[$idx]['text'], $paths);
        }
        $session = ['format' => $this->format, 'harness' => $this->label, 'startedAt' => $startedAt, 'turns' => $turns];
        if (count($models) === 1) {
            $session['model'] = reset($models);
        }

        return $session;
    }
}
