<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;
use Throwable;

final class MarkdownContent
{
    public const SLUG_RE = '/^[a-z0-9][a-z0-9-]*$/';

    private const FENCE = '---';

    public readonly string $name;

    /** @var list<string> */
    private array $extensions;

    private bool $recursive;

    private string $slugFrom;

    private string $draftField;

    private string $dateField;

    /**
     * @param  array{
     *     extensions?:list<string>,
     *     recursive?:bool,
     *     slugFrom?:string,
     *     draftField?:string,
     *     dateField?:string
     * }  $config
     */
    public function __construct(array $config = [])
    {
        $this->name = 'markdown';
        $this->extensions = array_map('strtolower', $config['extensions'] ?? ['.md', '.markdown']);
        $this->recursive = $config['recursive'] ?? true;
        $this->slugFrom = $config['slugFrom'] ?? 'frontMatter';
        $this->draftField = $config['draftField'] ?? 'draft';
        $this->dateField = $config['dateField'] ?? 'date';
    }

    /** @return array{yaml:?string,body:string,bodyLine:int} */
    public static function splitFrontMatter(string $source, string $path): array
    {
        $text = preg_replace('/^\xEF\xBB\xBF/', '', $source) ?? $source;
        $lines = preg_split('/\r?\n/', $text);
        if (! is_array($lines)) {
            $lines = [$text];
        }
        if (trim($lines[0] ?? '') !== self::FENCE) {
            return ['yaml' => null, 'body' => $text, 'bodyLine' => 1];
        }
        $end = -1;
        $count = count($lines);
        for ($i = 1; $i < $count; $i++) {
            if (trim($lines[$i]) === self::FENCE) {
                $end = $i;
                break;
            }
        }
        if ($end === -1) {
            throw new ContentValidationError($path, 'front matter opened with --- but never closed', 1);
        }
        $yaml = implode("\n", array_slice($lines, 1, $end - 1));
        $bodyStart = $end + 1;
        if (($lines[$bodyStart] ?? null) === '') {
            $bodyStart++;
        }

        return [
            'yaml' => $yaml,
            'body' => implode("\n", array_slice($lines, $bodyStart)),
            'bodyLine' => $bodyStart + 1,
        ];
    }

    /** @return array<string,mixed> */
    public static function parseFrontMatter(string $yaml, string $path): array
    {
        if (trim($yaml) === '') {
            return [];
        }
        $lines = explode("\n", $yaml);
        $index = 0;
        try {
            $value = self::parseBlock($lines, $index, 0);
        } catch (ContentValidationError $e) {
            throw $e;
        } catch (Throwable $e) {
            $firstLine = explode("\n", $e->getMessage())[0];
            $lineNo = $e->getCode() > 0 ? $e->getCode() + 1 : null;
            throw new ContentValidationError($path, "front matter is not valid YAML: {$firstLine}", $lineNo);
        }
        if (! is_array($value) || array_is_list($value)) {
            throw new ContentValidationError($path, 'front matter must be a YAML mapping (key: value lines)', 2);
        }

        /** @var array<string,mixed> $value */
        return $value;
    }

    /**
     * @param  array{path:string,source:string}  $input
     * @param  array{requiredFields?:list<string>,includeDrafts?:bool}  $options
     * @return array<string,mixed>
     */
    public function parse(array $input, array $options = []): array
    {
        $path = $input['path'];
        $source = $input['source'];
        $split = self::splitFrontMatter($source, $path);
        $frontMatter = $split['yaml'] === null ? [] : self::parseFrontMatter($split['yaml'], $path);

        foreach ($options['requiredFields'] ?? [] as $field) {
            $v = $frontMatter[$field] ?? null;
            if ($v === null || (is_string($v) && trim($v) === '')) {
                throw new ContentValidationError($path, "required front-matter field \"{$field}\" is missing or empty");
            }
        }

        $ext = pathinfo($path, PATHINFO_EXTENSION);
        $base = $ext !== '' ? basename($path, '.'.$ext) : basename($path);
        $slug = strtolower($base);
        if ($this->slugFrom === 'frontMatter' && array_key_exists('slug', $frontMatter)) {
            if (! is_string($frontMatter['slug'])) {
                throw new ContentValidationError($path, 'slug must be a string');
            }
            $slug = $frontMatter['slug'];
        }
        if (preg_match(self::SLUG_RE, $slug) !== 1) {
            throw new ContentValidationError(
                $path,
                "slug \"{$slug}\" is not lowercase letters, digits and hyphens starting with a letter or digit",
            );
        }

        $draftRaw = array_key_exists($this->draftField, $frontMatter) ? $frontMatter[$this->draftField] : null;
        if ($draftRaw !== null && ! is_bool($draftRaw)) {
            throw new ContentValidationError($path, "{$this->draftField} must be true or false");
        }
        $draft = $draftRaw === true;

        $record = [
            'slug' => $slug,
            'path' => $path,
            'frontMatter' => $frontMatter,
            'body' => $split['body'],
            'draft' => $draft,
        ];
        if (array_key_exists($this->dateField, $frontMatter)) {
            $date = self::normalizeDate($frontMatter[$this->dateField], $path, $this->dateField);
            if ($date !== null) {
                $record['date'] = $date;
            }
        }
        if (is_string($frontMatter['title'] ?? null)) {
            $record['title'] = $frontMatter['title'];
        }

        return $record;
    }

    /**
     * @param  array{requiredFields?:list<string>,includeDrafts?:bool}  $options
     * @return list<array<string,mixed>>
     */
    public function readDirectory(string $dir, array $options = []): array
    {
        if (! file_exists($dir)) {
            throw new ContentValidationError($dir, "content directory cannot be read: ENOENT: no such file or directory, stat '{$dir}'");
        }
        if (! is_dir($dir)) {
            throw new ContentValidationError($dir, 'content path is not a directory');
        }
        $files = $this->listFiles($dir);
        sort($files, SORT_STRING);

        $records = [];
        $seen = [];
        $includeDrafts = ($options['includeDrafts'] ?? false) === true;
        foreach ($files as $filePath) {
            $source = file_get_contents($filePath);
            if ($source === false) {
                throw new ContentValidationError($filePath, 'content file cannot be read');
            }
            $record = $this->parse(['source' => $source, 'path' => $filePath], $options);
            $slug = (string) $record['slug'];
            if (isset($seen[$slug])) {
                throw new ContentValidationError($filePath, "slug \"{$slug}\" is already used by {$seen[$slug]}");
            }
            $seen[$slug] = $filePath;
            if ($record['draft'] && ! $includeDrafts) {
                continue;
            }
            $records[] = $record;
        }

        usort($records, static function (array $a, array $b): int {
            $da = is_string($a['date'] ?? null) ? $a['date'] : '';
            $db = is_string($b['date'] ?? null) ? $b['date'] : '';
            if ($da !== $db) {
                return $da < $db ? 1 : -1;
            }

            return strcmp((string) $a['slug'], (string) $b['slug']);
        });

        return $records;
    }

    /** @return list<string> */
    private function listFiles(string $dir): array
    {
        $entries = scandir($dir);
        if (! is_array($entries)) {
            return [];
        }
        $out = [];
        foreach ($entries as $name) {
            if ($name === '.' || $name === '..') {
                continue;
            }
            $full = rtrim($dir, '/').'/'.$name;
            if (is_dir($full)) {
                if ($this->recursive) {
                    $out = array_merge($out, $this->listFiles($full));
                }
            } else {
                $ext = pathinfo($name, PATHINFO_EXTENSION);
                $dotExt = $ext !== '' ? '.'.strtolower($ext) : '';
                if (in_array($dotExt, $this->extensions, true)) {
                    $out[] = $full;
                }
            }
        }

        return $out;
    }

    private static function normalizeDate(mixed $raw, string $path, string $field): ?string
    {
        if ($raw === null || $raw === '') {
            return null;
        }
        $str = is_scalar($raw) ? (string) $raw : '';
        if ($str === '') {
            throw new ContentValidationError($path, "{$field} is not a date: ".json_encode($raw));
        }
        try {
            $dt = new \DateTimeImmutable($str, new \DateTimeZone('UTC'));
        } catch (Throwable) {
            throw new ContentValidationError($path, "{$field} is not a date: ".json_encode($raw));
        }
        // Reject strings like "not-a-date" that DateTimeImmutable might not accept, or check sanity.
        if (preg_match('/\d{4}/', $str) !== 1 && strtotime($str) === false) {
            throw new ContentValidationError($path, "{$field} is not a date: ".json_encode($raw));
        }

        return $dt->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
    }

    /**
     * @param  list<string>  $lines
     */
    private static function parseBlock(array $lines, int &$index, int $minIndent): mixed
    {
        $count = count($lines);
        while ($index < $count) {
            $raw = $lines[$index];
            $trimmed = trim($raw);
            if ($trimmed === '' || str_starts_with($trimmed, '#')) {
                $index++;

                continue;
            }
            break;
        }
        if ($index >= $count) {
            return [];
        }

        $firstRaw = $lines[$index];
        if (preg_match('/^\t/', $firstRaw) === 1) {
            throw new RuntimeException('Tabs are not allowed as indentation', $index + 1);
        }
        $indent = strlen($firstRaw) - strlen(ltrim($firstRaw, ' '));
        $firstTrimmed = ltrim($firstRaw, ' ');

        // Top-level sequence?
        if ($firstTrimmed === '-' || str_starts_with($firstTrimmed, '- ')) {
            return self::parseSequence($lines, $index, $indent);
        }

        // Check if first non-empty line is a mapping entry (key: ...).
        if (! self::hasMappingColon($firstTrimmed)) {
            $index++;

            return self::parseScalar($firstTrimmed, $index);
        }

        $map = [];
        while ($index < $count) {
            $raw = $lines[$index];
            $trimmed = trim($raw);
            if ($trimmed === '' || str_starts_with($trimmed, '#')) {
                $index++;

                continue;
            }
            if (preg_match('/^ *\t/', $raw) === 1) {
                throw new RuntimeException('Tabs are not allowed as indentation', $index + 1);
            }
            $curIndent = strlen($raw) - strlen(ltrim($raw, ' '));
            if ($curIndent < $indent) {
                break;
            }
            if ($curIndent > $indent) {
                throw new RuntimeException('Unexpected indentation', $index + 1);
            }
            $content = substr($raw, $curIndent);
            if ($content === '-' || str_starts_with($content, '- ')) {
                break;
            }
            [$key, $rest] = self::splitMappingLine($content, $index + 1);
            $index++;
            $restTrim = trim($rest);
            if ($restTrim === '' || str_starts_with($restTrim, '#')) {
                // Peek next non-empty line to see if nested block exists.
                $peek = $index;
                while ($peek < $count && (trim($lines[$peek]) === '' || str_starts_with(trim($lines[$peek]), '#'))) {
                    $peek++;
                }
                if ($peek < $count) {
                    $nextRaw = $lines[$peek];
                    $nextIndent = strlen($nextRaw) - strlen(ltrim($nextRaw, ' '));
                    $nextContent = ltrim($nextRaw, ' ');
                    if ($nextIndent > $curIndent || ($nextIndent === $curIndent && ($nextContent === '-' || str_starts_with($nextContent, '- ')))) {
                        $index = $peek;
                        $map[$key] = self::parseBlock($lines, $index, $nextIndent);

                        continue;
                    }
                }
                $map[$key] = null;
            } elseif ($restTrim === '|' || $restTrim === '|-' || $restTrim === '>' || $restTrim === '>-') {
                $map[$key] = self::parseMultilineScalar($lines, $index, $curIndent, $restTrim);
            } else {
                $map[$key] = self::parseScalar($restTrim, $index);
            }
        }

        return $map;
    }

    /**
     * @param  list<string>  $lines
     * @return list<mixed>
     */
    private static function parseSequence(array $lines, int &$index, int $indent): array
    {
        $items = [];
        $count = count($lines);
        while ($index < $count) {
            $raw = $lines[$index];
            $trimmed = trim($raw);
            if ($trimmed === '' || str_starts_with($trimmed, '#')) {
                $index++;

                continue;
            }
            $curIndent = strlen($raw) - strlen(ltrim($raw, ' '));
            if ($curIndent < $indent) {
                break;
            }
            if ($curIndent > $indent) {
                throw new RuntimeException('Unexpected indentation in sequence', $index + 1);
            }
            $content = substr($raw, $curIndent);
            if ($content !== '-' && ! str_starts_with($content, '- ')) {
                break;
            }
            $rest = trim(substr($content, 1));
            $index++;
            if ($rest === '' || str_starts_with($rest, '#')) {
                $items[] = self::parseBlock($lines, $index, $curIndent + 1);
            } else {
                $items[] = self::parseScalar($rest, $index);
            }
        }

        return $items;
    }

    /** @param list<string> $lines */
    private static function parseMultilineScalar(array $lines, int &$index, int $parentIndent, string $indicator): string
    {
        $folded = str_starts_with($indicator, '>');
        $strip = str_ends_with($indicator, '-');
        $collected = [];
        $blockIndent = null;
        $count = count($lines);
        while ($index < $count) {
            $raw = $lines[$index];
            if (trim($raw) === '') {
                $collected[] = '';
                $index++;

                continue;
            }
            $curIndent = strlen($raw) - strlen(ltrim($raw, ' '));
            if ($curIndent <= $parentIndent) {
                break;
            }
            $blockIndent ??= $curIndent;
            $collected[] = substr($raw, min($blockIndent, strlen($raw)));
            $index++;
        }
        $joined = $folded ? implode(' ', $collected) : implode("\n", $collected);

        return $strip ? rtrim($joined, "\n") : $joined."\n";
    }

    private static function hasMappingColon(string $line): bool
    {
        $inSingle = false;
        $inDouble = false;
        $len = strlen($line);
        for ($i = 0; $i < $len; $i++) {
            $ch = $line[$i];
            if ($inSingle) {
                if ($ch === "'") {
                    $inSingle = false;
                }

                continue;
            }
            if ($inDouble) {
                if ($ch === '\\') {
                    $i++;

                    continue;
                }
                if ($ch === '"') {
                    $inDouble = false;
                }

                continue;
            }
            if ($ch === "'") {
                $inSingle = true;
            } elseif ($ch === '"') {
                $inDouble = true;
            } elseif ($ch === ':' && ($i + 1 === $len || $line[$i + 1] === ' ' || $line[$i + 1] === "\t")) {
                return true;
            }
        }

        return false;
    }

    /** @return array{0:string,1:string} */
    private static function splitMappingLine(string $line, int $lineNo): array
    {
        $inSingle = false;
        $inDouble = false;
        $len = strlen($line);
        for ($i = 0; $i < $len; $i++) {
            $ch = $line[$i];
            if ($inSingle) {
                if ($ch === "'") {
                    $inSingle = false;
                }

                continue;
            }
            if ($inDouble) {
                if ($ch === '\\') {
                    $i++;

                    continue;
                }
                if ($ch === '"') {
                    $inDouble = false;
                }

                continue;
            }
            if ($ch === "'") {
                $inSingle = true;
            } elseif ($ch === '"') {
                $inDouble = true;
            } elseif ($ch === ':' && ($i + 1 === $len || $line[$i + 1] === ' ' || $line[$i + 1] === "\t")) {
                $rawKey = trim(substr($line, 0, $i));
                if ($rawKey === '') {
                    throw new RuntimeException('Empty mapping key', $lineNo);
                }
                $key = self::unquoteKey($rawKey, $lineNo);
                $rest = substr($line, $i + 1);

                return [$key, $rest];
            }
        }
        throw new RuntimeException('Implicit map keys need to be followed by map values', $lineNo);
    }

    private static function unquoteKey(string $raw, int $lineNo): string
    {
        $val = self::parseScalar($raw, $lineNo);

        return is_scalar($val) ? (string) $val : $raw;
    }

    private static function stripInlineComment(string $raw): string
    {
        $inSingle = false;
        $inDouble = false;
        $len = strlen($raw);
        for ($i = 0; $i < $len; $i++) {
            $ch = $raw[$i];
            if ($inSingle) {
                if ($ch === "'") {
                    $inSingle = false;
                }

                continue;
            }
            if ($inDouble) {
                if ($ch === '\\') {
                    $i++;

                    continue;
                }
                if ($ch === '"') {
                    $inDouble = false;
                }

                continue;
            }
            if ($ch === "'") {
                $inSingle = true;
            } elseif ($ch === '"') {
                $inDouble = true;
            } elseif ($ch === '#' && ($i === 0 || $raw[$i - 1] === ' ' || $raw[$i - 1] === "\t")) {
                return rtrim(substr($raw, 0, $i));
            }
        }

        return $raw;
    }

    private static function parseScalar(string $raw, int $lineNo): mixed
    {
        $val = trim(self::stripInlineComment($raw));
        if ($val === '' || $val === 'null' || $val === '~') {
            return null;
        }
        if ($val === 'true') {
            return true;
        }
        if ($val === 'false') {
            return false;
        }
        if (str_starts_with($val, '"')) {
            if (! str_ends_with($val, '"') || strlen($val) < 2) {
                throw new RuntimeException('Missing closing double quote', $lineNo);
            }
            $decoded = json_decode($val);
            if (json_last_error() !== JSON_ERROR_NONE) {
                throw new RuntimeException('Invalid double-quoted string', $lineNo);
            }

            return $decoded;
        }
        if (str_starts_with($val, "'")) {
            if (! str_ends_with($val, "'") || strlen($val) < 2) {
                throw new RuntimeException('Missing closing single quote', $lineNo);
            }

            return str_replace("''", "'", substr($val, 1, -1));
        }
        if (str_starts_with($val, '[')) {
            if (! str_ends_with($val, ']')) {
                throw new RuntimeException('Missing closing bracket ]', $lineNo);
            }
            $inner = trim(substr($val, 1, -1));
            if ($inner === '') {
                return [];
            }

            return array_map(static fn (string $part): mixed => self::parseScalar($part, $lineNo), self::splitFlowItems($inner));
        }
        if (str_starts_with($val, '{')) {
            if (! str_ends_with($val, '}')) {
                throw new RuntimeException('Missing closing brace }', $lineNo);
            }
            $inner = trim(substr($val, 1, -1));
            if ($inner === '') {
                return [];
            }
            $out = [];
            foreach (self::splitFlowItems($inner) as $pair) {
                [$k, $v] = self::splitMappingLine(trim($pair), $lineNo);
                $out[$k] = self::parseScalar($v, $lineNo);
            }

            return $out;
        }
        if (preg_match('/^-?(?:0|[1-9][0-9]*)$/', $val) === 1) {
            return (int) $val;
        }
        if (preg_match('/^-?(?:0|[1-9][0-9]*)\.[0-9]+$/', $val) === 1) {
            return (float) $val;
        }

        return $val;
    }

    /** @return list<string> */
    private static function splitFlowItems(string $inner): array
    {
        $items = [];
        $cur = '';
        $depth = 0;
        $inSingle = false;
        $inDouble = false;
        $len = strlen($inner);
        for ($i = 0; $i < $len; $i++) {
            $ch = $inner[$i];
            if ($inSingle) {
                $cur .= $ch;
                if ($ch === "'") {
                    $inSingle = false;
                }

                continue;
            }
            if ($inDouble) {
                $cur .= $ch;
                if ($ch === '\\' && $i + 1 < $len) {
                    $cur .= $inner[++$i];

                    continue;
                }
                if ($ch === '"') {
                    $inDouble = false;
                }

                continue;
            }
            if ($ch === "'") {
                $inSingle = true;
                $cur .= $ch;
            } elseif ($ch === '"') {
                $inDouble = true;
                $cur .= $ch;
            } elseif ($ch === '[' || $ch === '{') {
                $depth++;
                $cur .= $ch;
            } elseif ($ch === ']' || $ch === '}') {
                $depth--;
                $cur .= $ch;
            } elseif ($ch === ',' && $depth === 0) {
                $items[] = $cur;
                $cur = '';
            } else {
                $cur .= $ch;
            }
        }
        if (trim($cur) !== '') {
            $items[] = $cur;
        }

        return $items;
    }
}
