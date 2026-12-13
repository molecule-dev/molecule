<?php

declare(strict_types=1);

namespace Molecule\AITools;

use Throwable;

final class InputNormalizer
{
    /** @var array<string,list<string>> */
    private const array PARAM_ALIASES = [
        'command' => ['cmd', 'shell', 'script', 'bash', 'commandLine', 'command_line', 'run'],
        'path' => ['file', 'filePath', 'file_path', 'filename', 'file_name', 'filepath', 'target'],
        'content' => ['contents', 'body', 'text', 'data', 'source', 'markdown', 'fileContent', 'file_content'],
        'pattern' => ['query', 'regex', 'search', 'searchPattern', 'search_pattern', 'text'],
        'old_path' => ['from', 'src', 'source', 'sourcePath', 'source_path', 'oldPath', 'old'],
        'new_path' => ['to', 'dest', 'destination', 'destinationPath', 'destination_path', 'newPath', 'new'],
        'name' => ['skill', 'skillName', 'skill_name', 'title', 'planName', 'plan_name'],
        'cwd' => ['dir', 'directory', 'workdir', 'workingDirectory', 'working_directory'],
        'include' => ['glob', 'filePattern', 'file_pattern'],
    ];

    /**
     * @param  array<string,mixed>  $schema
     * @return array{input:array<string,mixed>,missing:list<string>,aliased:list<string>}
     */
    public static function normalizeToolInput(array $schema, mixed $raw): array
    {
        $input = is_array($raw) && ! array_is_list($raw) ? $raw : [];
        $properties = is_array($schema['parameters']['properties'] ?? null) ? $schema['parameters']['properties'] : [];
        $declared = array_keys($properties);
        $declaredSet = array_fill_keys($declared, true);
        $aliased = [];

        foreach ($declared as $key) {
            if (self::present($input, $key)) {
                continue;
            }
            $candidates = [...self::caseVariants($key), ...(self::PARAM_ALIASES[$key] ?? [])];
            foreach ($candidates as $alias) {
                if (isset($declaredSet[$alias])) {
                    continue;
                }
                if (! self::present($input, $alias)) {
                    continue;
                }
                $input[$key] = $input[$alias];
                $aliased[] = $alias.'→'.$key;
                break;
            }
        }

        foreach ($declared as $key) {
            if (($properties[$key]['type'] ?? null) !== 'string') {
                continue;
            }
            if (! array_key_exists($key, $input)) {
                continue;
            }
            $value = $input[$key];
            if (is_int($value) || is_float($value)) {
                $input[$key] = (string) $value;
            } elseif (is_bool($value)) {
                $input[$key] = $value ? 'true' : 'false';
            }
        }

        $required = is_array($schema['parameters']['required'] ?? null) ? $schema['parameters']['required'] : [];
        $missing = [];
        foreach ($required as $key) {
            if (! self::present($input, $key)) {
                $missing[] = $key;
            } elseif (is_string($input[$key]) && trim($input[$key]) === '' && $key !== 'content') {
                $missing[] = $key;
            }
        }

        return ['input' => $input, 'missing' => $missing, 'aliased' => $aliased];
    }

    /**
     * @param  array<string,mixed>  $schema
     * @param  array<string,mixed>  $input
     * @param  list<string>  $missing
     */
    public static function missingParamError(array $schema, array $input, array $missing): string
    {
        $properties = is_array($schema['parameters']['properties'] ?? null) ? $schema['parameters']['properties'] : [];
        $sent = array_keys($input);
        $names = implode(', ', array_map(static fn (string $k): string => '"'.$k.'"', $missing));
        $example = [];
        foreach (is_array($schema['parameters']['required'] ?? null) ? $schema['parameters']['required'] : [] as $k) {
            $type = is_string($properties[$k]['type'] ?? null) ? $properties[$k]['type'] : 'value';
            $example[$k] = '<'.$type.'>';
        }
        $exampleJson = json_encode($example === [] ? (object) [] : $example, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);

        return $schema['name'].' needs '.(count($missing) === 1 ? 'the parameter' : 'the parameters').' '.$names.'. '
            .($sent !== [] ? 'You sent: '.implode(', ', $sent).'. ' : 'You sent no parameters. ')
            .'Call it as '.$exampleJson.'. This is a parameter-name problem, not a broken tool — '
            .'retry the same call with the names above.';
    }

    /**
     * @param  array<string,mixed>  $schema
     * @param  callable(array<string,mixed>):mixed  $impl
     * @param  array{redactError?:callable(string):string}  $options
     * @return \Closure(mixed):mixed
     */
    public static function guardToolExecute(array $schema, callable $impl, array $options = []): \Closure
    {
        $redactError = $options['redactError'] ?? Utilities::redactSecrets(...);

        return static function (mixed $raw) use ($schema, $impl, $redactError): mixed {
            $normalized = self::normalizeToolInput($schema, $raw);
            $input = $normalized['input'];
            $missing = $normalized['missing'];
            try {
                return $impl($input);
            } catch (ToolInputError $e) {
                return ['error' => $e->getMessage()];
            } catch (Throwable $e) {
                if ($missing !== []) {
                    return ['error' => self::missingParamError($schema, $input, $missing)];
                }
                $message = $redactError($e->getMessage());
                $sent = array_keys($input);
                $required = is_array($schema['parameters']['required'] ?? null) ? $schema['parameters']['required'] : [];

                return [
                    'error' => $schema['name'].' failed: '.$message.'. Parameters sent: '.($sent !== [] ? implode(', ', $sent) : '(none)').'. '
                        .'This tool expects '.json_encode($required, JSON_THROW_ON_ERROR).' — check them and retry.',
                ];
            }
        };
    }

    /**
     * @param  array<string,mixed>  $tool
     * @param  array{redactError?:callable(string):string}  $options
     * @return array<string,mixed>
     */
    public static function guardAITool(array $tool, array $options = []): array
    {
        $schema = ['name' => $tool['name'], 'parameters' => $tool['parameters'] ?? []];
        $copy = $tool;
        $copy['execute'] = self::guardToolExecute($schema, $tool['execute'], $options);

        return $copy;
    }

    /** @return list<string> */
    private static function caseVariants(string $key): array
    {
        $camel = (string) preg_replace_callback('/_([a-z])/', static fn (array $m): string => strtoupper($m[1]), $key);
        $snake = strtolower((string) preg_replace('/([a-z0-9])([A-Z])/', '$1_$2', $key));

        return array_values(array_filter([$camel, $snake], static fn (string $v): bool => $v !== $key));
    }

    /** @param array<string,mixed> $obj */
    private static function present(array $obj, string $key): bool
    {
        return array_key_exists($key, $obj) && $obj[$key] !== null;
    }
}
