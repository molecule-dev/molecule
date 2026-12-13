<?php

declare(strict_types=1);

namespace Molecule\AI;

use Molecule\Bonds;
use Molecule\Core\AI;
use Molecule\Core\Http;
use RuntimeException;
use Throwable;

final readonly class WorkflowEngine
{
    /** @var array<string,callable(array<string,mixed>):mixed> */
    private array $triggers;

    /** @var array<string,callable(array<string,mixed>):mixed> */
    private array $actions;

    /** @var \Closure(string,array<string,mixed>):bool */
    private \Closure $evaluateCondition;

    /** @param array<string,mixed> $opts */
    public function __construct(private Bonds $bonds, array $opts)
    {
        $this->triggers = is_array($opts['triggers'] ?? null) ? $opts['triggers'] : [];
        $this->actions = is_array($opts['actions'] ?? null) ? $opts['actions'] : [];
        $custom = $opts['conditionEvaluator'] ?? null;
        $this->evaluateCondition = is_callable($custom)
            ? \Closure::fromCallable($custom)
            : SafeConditionEvaluator::evaluate(...);
    }

    /**
     * @param  array<string,mixed>  $def
     * @return array{ok:bool,context:array<string,mixed>,trace:list<array<string,mixed>>}
     */
    public function execute(array $def): array
    {
        $triggerName = (string) ($def['trigger'] ?? '');
        $triggerFn = $this->triggers[$triggerName] ?? null;
        if ($triggerFn === null) {
            return [
                'ok' => false,
                'context' => [],
                'trace' => [[
                    'index' => -1,
                    'type' => 'condition',
                    'outcome' => 'errored',
                    'error' => "Unknown trigger: {$triggerName}",
                ]],
            ];
        }
        $ctx = is_array($def['triggerInput'] ?? null) ? $def['triggerInput'] : [];
        try {
            $triggerOut = $triggerFn($ctx);
            if (is_array($triggerOut)) {
                $ctx = array_replace($ctx, $triggerOut);
            }
        } catch (Throwable $err) {
            return [
                'ok' => false,
                'context' => $ctx,
                'trace' => [[
                    'index' => -1,
                    'type' => 'condition',
                    'outcome' => 'errored',
                    'error' => $err->getMessage(),
                ]],
            ];
        }

        $trace = [];
        $steps = is_array($def['steps'] ?? null) ? $def['steps'] : [];
        foreach ($steps as $i => $step) {
            $type = (string) ($step['type'] ?? '');
            try {
                if ($type === 'condition') {
                    $ok = ($this->evaluateCondition)((string) ($step['expression'] ?? ''), $ctx);
                    $trace[] = ['index' => $i, 'type' => $type, 'outcome' => $ok ? 'executed' : 'skipped'];
                    if (! $ok) {
                        return ['ok' => true, 'context' => $ctx, 'trace' => $trace];
                    }
                } elseif ($type === 'delay') {
                    $ms = max(0, (int) ($step['ms'] ?? 0));
                    if ($ms > 0) {
                        usleep($ms * 1000);
                    }
                    $trace[] = ['index' => $i, 'type' => $type, 'outcome' => 'executed'];
                } elseif ($type === 'action') {
                    $actionName = (string) ($step['action'] ?? '');
                    $actionFn = $this->actions[$actionName] ?? null;
                    if ($actionFn === null) {
                        throw new RuntimeException("Unknown action: {$actionName}");
                    }
                    $params = self::resolveTemplates(is_array($step['params'] ?? null) ? $step['params'] : [], $ctx);
                    $result = $actionFn(is_array($params) ? $params : []);
                    if (! empty($step['output'])) {
                        self::setContextPath($ctx, (string) $step['output'], $result);
                    }
                    $trace[] = ['index' => $i, 'type' => $type, 'outcome' => 'executed'];
                } elseif ($type === 'http') {
                    $url = (string) self::resolveTemplates((string) ($step['url'] ?? ''), $ctx);
                    $options = ['method' => (string) ($step['method'] ?? 'GET')];
                    if (isset($step['headers'])) {
                        $options['headers'] = self::resolveTemplates($step['headers'], $ctx);
                    }
                    if (isset($step['params'])) {
                        $options['params'] = self::resolveTemplates($step['params'], $ctx);
                    }
                    if (array_key_exists('body', $step)) {
                        $options['body'] = self::resolveTemplates($step['body'], $ctx);
                    }
                    $res = (new Http($this->bonds))->request($url, $options);
                    if (! empty($step['output'])) {
                        self::setContextPath($ctx, (string) $step['output'], [
                            'status' => $res['status'],
                            'statusText' => $res['statusText'],
                            'headers' => $res['headers'],
                            'data' => $res['data'],
                        ]);
                    }
                    $trace[] = ['index' => $i, 'type' => $type, 'outcome' => 'executed'];
                } elseif ($type === 'ai_prompt') {
                    $aiCore = new AI($this->bonds);
                    if (! $aiCore->hasProvider()) {
                        throw new RuntimeException('No AI provider bonded — ai_prompt step requires one');
                    }
                    $ai = $aiCore->requireProvider();
                    $chatFn = [$ai, 'chat'];
                    if (! is_callable($chatFn)) {
                        throw new RuntimeException('Bonded AI provider does not implement chat()');
                    }
                    $prompt = (string) self::resolveTemplates((string) ($step['prompt'] ?? ''), $ctx);
                    $answer = '';
                    $stream = $chatFn(['messages' => [['role' => 'user', 'content' => $prompt]]]);
                    if (is_iterable($stream)) {
                        foreach ($stream as $event) {
                            if (is_array($event) && ($event['type'] ?? null) === 'text') {
                                $answer .= (string) ($event['content'] ?? '');
                            }
                        }
                    }
                    self::setContextPath($ctx, (string) $step['output'], $answer);
                    $trace[] = ['index' => $i, 'type' => $type, 'outcome' => 'executed'];
                } else {
                    throw new RuntimeException("Unsupported step type: {$type}");
                }
            } catch (Throwable $err) {
                $trace[] = ['index' => $i, 'type' => $type, 'outcome' => 'errored', 'error' => $err->getMessage()];

                return ['ok' => false, 'context' => $ctx, 'trace' => $trace];
            }
        }

        return ['ok' => true, 'context' => $ctx, 'trace' => $trace];
    }

    /** @param array<string,mixed> $ctx */
    private static function resolveTemplates(mixed $value, array $ctx): mixed
    {
        if (is_string($value)) {
            return (string) preg_replace_callback('/\$\{\$\.([^}]+)\}/', static function (array $m) use ($ctx): string {
                $cur = $ctx;
                foreach (explode('.', $m[1]) as $part) {
                    if (is_array($cur) && array_key_exists($part, $cur)) {
                        $cur = $cur[$part];
                    } else {
                        return '';
                    }
                }

                return $cur === null ? '' : (is_bool($cur) ? ($cur ? 'true' : 'false') : (string) $cur);
            }, $value);
        }
        if (is_array($value)) {
            $out = [];
            foreach ($value as $k => $v) {
                $out[$k] = self::resolveTemplates($v, $ctx);
            }

            return $out;
        }

        return $value;
    }

    /** @param array<string,mixed> $ctx */
    private static function setContextPath(array &$ctx, string $path, mixed $value): void
    {
        $parts = explode('.', $path);
        $cur = &$ctx;
        for ($i = 0; $i < count($parts) - 1; $i++) {
            $k = $parts[$i];
            if (! isset($cur[$k]) || ! is_array($cur[$k])) {
                $cur[$k] = [];
            }
            $cur = &$cur[$k];
        }
        $cur[$parts[count($parts) - 1]] = $value;
    }
}
