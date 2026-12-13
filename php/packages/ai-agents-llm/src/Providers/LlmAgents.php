<?php

declare(strict_types=1);

namespace Molecule\Providers;

use InvalidArgumentException;
use Molecule\AI\ChatProvider;
use Molecule\Bonds;
use Molecule\Core\AI;
use RuntimeException;
use Throwable;

final readonly class LlmAgents
{
    public string $name;

    public function __construct(private Bonds $bonds)
    {
        $this->name = 'llm';
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array<string,mixed>
     */
    public function run(array $input): array
    {
        $task = is_string($input['task'] ?? null) ? $input['task'] : '';
        $inputMessages = is_array($input['messages'] ?? null) ? $input['messages'] : [];
        if ($task === '' && $inputMessages === []) {
            throw new RuntimeException('AgentRunInput requires a `task` string or a non-empty `messages` array.');
        }
        if ($task !== '' && $inputMessages !== []) {
            throw new RuntimeException('AgentRunInput accepts either `task` or `messages`, not both. Put the task in the `messages` history (as the last user message) or drop one of the two.');
        }

        $toolResultLimit = null;
        if (array_key_exists('maxToolResultChars', $input) && $input['maxToolResultChars'] !== null) {
            $rawLimit = $input['maxToolResultChars'];
            if (! is_int($rawLimit) && ! is_float($rawLimit) || ! is_finite((float) $rawLimit) || (int) floor((float) $rawLimit) < 1) {
                throw new RuntimeException("`maxToolResultChars` must be a finite number of at least 1 character (received {$rawLimit}; fractional values are floored).");
            }
            $toolResultLimit = (int) floor((float) $rawLimit);
        }

        $rawSteps = $input['maxSteps'] ?? 10;
        if ((! is_int($rawSteps) && ! is_float($rawSteps)) || ! is_finite((float) $rawSteps)) {
            throw new InvalidArgumentException('maxSteps must be finite');
        }
        $maxSteps = (int) $rawSteps;

        $aiCore = new AI($this->bonds);
        $ai = ! empty($input['provider'])
            ? $aiCore->getProviderByName((string) $input['provider'])
            : $aiCore->requireProvider();
        if (! $ai instanceof ChatProvider) {
            $provName = (string) ($input['provider'] ?? '');
            throw new RuntimeException($provName !== '' ? "AI provider \"{$provName}\" is not bonded." : 'Bonded AI provider does not implement ChatProvider.');
        }

        $messages = $inputMessages !== [] ? array_values($inputMessages) : [['role' => 'user', 'content' => $task]];
        $steps = [];
        $usage = ['inputTokens' => 0, 'outputTokens' => 0];
        $lastText = '';
        $tools = is_array($input['tools'] ?? null) ? array_values($input['tools']) : [];
        $onEvent = is_callable($input['onEvent'] ?? null) ? $input['onEvent'] : null;

        $modelTurn = function (bool $offerTools, array $trailingMessages = []) use (&$messages, &$usage, $ai, $input, $tools, $onEvent): array {
            $reqMessages = $trailingMessages !== [] ? [...$messages, ...$trailingMessages] : $messages;
            $params = [
                'messages' => $reqMessages,
                'stream' => ($input['stream'] ?? true) !== false,
            ];
            foreach (['system', 'model', 'maxTokens', 'temperature', 'thinking', 'cacheControl', 'signal'] as $k) {
                if (array_key_exists($k, $input) && $input[$k] !== null) {
                    $params[$k] = $input[$k];
                }
            }
            if ($offerTools && $tools !== []) {
                $params['tools'] = $tools;
            }
            $turn = self::drainStream($ai->chat($params), $usage, $onEvent);
            if ($turn['errorMessage'] !== null) {
                throw new RuntimeException('AI provider error during agent run: '.$turn['errorMessage']);
            }

            return $turn;
        };

        try {
            for ($step = 0; $step < $maxSteps; $step++) {
                $turn = $modelTurn(true);
                if ($turn['text'] !== '') {
                    $lastText = $turn['text'];
                }
                $assistantContent = [];
                if ($turn['text'] !== '') {
                    $assistantContent[] = ['type' => 'text', 'text' => $turn['text']];
                }
                foreach ($turn['toolUses'] as $tu) {
                    $assistantContent[] = ['type' => 'tool_use', 'id' => $tu['id'], 'name' => $tu['name'], 'input' => $tu['input']];
                }
                $assistantMsg = ['role' => 'assistant', 'content' => $assistantContent];
                if ($turn['reasoning'] !== null) {
                    $assistantMsg['reasoning'] = $turn['reasoning'];
                }
                $messages[] = $assistantMsg;

                if ($turn['toolUses'] === []) {
                    return ['output' => $turn['text'], 'steps' => $steps, 'usage' => $usage];
                }

                $resultBlocks = [];
                $toolCalls = [];
                foreach ($turn['toolUses'] as $tu) {
                    $signal = $input['signal'] ?? null;
                    $aborted = is_callable($signal) ? (bool) $signal() : (is_array($signal) && ! empty($signal['aborted']));
                    if ($aborted) {
                        throw new RuntimeException('Agent run aborted before tool execution completed.');
                    }
                    $matched = null;
                    foreach ($tools as $candidate) {
                        if (($candidate['name'] ?? null) === $tu['name']) {
                            $matched = $candidate;
                            break;
                        }
                    }
                    $isError = false;
                    if ($matched === null) {
                        $result = 'Error: unknown tool "'.$tu['name'].'".';
                        $isError = true;
                    } else {
                        try {
                            $result = ($matched['execute'])($tu['input']);
                        } catch (Throwable $err) {
                            $result = 'Error: '.$err->getMessage();
                            $isError = true;
                        }
                    }
                    $toolCalls[] = ['id' => $tu['id'], 'name' => $tu['name'], 'input' => $tu['input'], 'result' => $result, 'isError' => $isError];
                    $resultBlocks[] = [
                        'type' => 'tool_result',
                        'tool_use_id' => $tu['id'],
                        'content' => self::boundToolResult(self::stringifyResult($result), $toolResultLimit),
                    ];
                }
                $messages[] = ['role' => 'user', 'content' => $resultBlocks];
                $stepRow = $turn['text'] !== ''
                    ? ['text' => $turn['text'], 'toolCalls' => $toolCalls]
                    : ['toolCalls' => $toolCalls];
                $steps[] = $stepRow;
            }

            if (($input['finalSynthesisOnBudgetExhaustion'] ?? false) === true) {
                $finalTurn = $modelTurn(false, [[
                    'role' => 'user',
                    'content' => 'The step budget is exhausted and no further tool calls are allowed. Do not request more tools. Answer now, using only the evidence already gathered in this conversation, and briefly state anything you had to leave unchecked.',
                ]]);
                if ($finalTurn['toolUses'] !== []) {
                    throw new RuntimeException('Agent step budget exhausted and the final synthesis turn requested another tool instead of answering; no further tool calls are allowed.');
                }
                if (trim($finalTurn['text']) === '') {
                    if ($finalTurn['reasoning'] !== null && trim($finalTurn['reasoning']) !== '') {
                        throw new RuntimeException('Agent step budget exhausted and the final synthesis turn returned only reasoning text and no answer.');
                    }
                    throw new RuntimeException('Agent step budget exhausted and the final synthesis turn produced no answer.');
                }

                return ['output' => $finalTurn['text'], 'steps' => $steps, 'usage' => $usage];
            }

            return [
                'output' => $lastText !== '' ? $lastText : 'Agent stopped: step budget exhausted before a final answer.',
                'steps' => $steps,
                'usage' => $usage,
            ];
        } catch (Throwable $err) {
            throw new AgentRunError($err->getMessage(), $usage, $steps, $err);
        }
    }

    /**
     * @param  iterable<array<string,mixed>>  $stream
     * @param  array<string,int>  $usage
     * @param  (callable(array<string,mixed>):void)|null  $onEvent
     * @return array{text:string,reasoning:?string,toolUses:list<array{id:string,name:string,input:mixed}>,errorMessage:?string}
     */
    private static function drainStream(iterable $stream, array &$usage, ?callable $onEvent): array
    {
        $text = '';
        $reasoning = null;
        $toolUses = [];
        $errorMessage = null;
        $sawDone = false;
        $lastSnapshot = null;
        try {
            foreach ($stream as $event) {
                switch ($event['type'] ?? null) {
                    case 'text':
                        $text .= (string) ($event['content'] ?? '');
                        break;
                    case 'thinking':
                        $reasoning = ($reasoning ?? '').(string) ($event['content'] ?? '');
                        break;
                    case 'tool_use':
                        $toolUses[] = ['id' => (string) $event['id'], 'name' => (string) $event['name'], 'input' => $event['input'] ?? null];
                        break;
                    case 'usage':
                        if (is_array($event['usage'] ?? null)) {
                            $lastSnapshot = $event['usage'];
                        }
                        break;
                    case 'error':
                        $errorMessage ??= (string) ($event['message'] ?? '');
                        break;
                    case 'done':
                        $sawDone = true;
                        if (is_array($event['usage'] ?? null)) {
                            self::addUsage($usage, $event['usage']);
                        }
                        break;
                }
                if ($onEvent !== null) {
                    $onEvent($event);
                }
            }
        } finally {
            if (! $sawDone && $lastSnapshot !== null) {
                self::addUsage($usage, $lastSnapshot);
            }
        }

        return compact('text', 'reasoning', 'toolUses', 'errorMessage');
    }

    /**
     * @param  array<string,int>  $total
     * @param  array<string,mixed>  $delta
     */
    private static function addUsage(array &$total, array $delta): void
    {
        $total['inputTokens'] += (int) ($delta['inputTokens'] ?? 0);
        $total['outputTokens'] += (int) ($delta['outputTokens'] ?? 0);
        if (isset($delta['cacheCreationInputTokens'])) {
            $total['cacheCreationInputTokens'] = ($total['cacheCreationInputTokens'] ?? 0) + (int) $delta['cacheCreationInputTokens'];
        }
        if (isset($delta['cacheReadInputTokens'])) {
            $total['cacheReadInputTokens'] = ($total['cacheReadInputTokens'] ?? 0) + (int) $delta['cacheReadInputTokens'];
        }
    }

    private static function stringifyResult(mixed $result): string
    {
        if (is_string($result)) {
            return $result;
        }
        try {
            return json_encode($result, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        } catch (Throwable) {
            return is_scalar($result) ? (string) $result : get_debug_type($result);
        }
    }

    private static function boundToolResult(string $serialized, ?int $maxChars): string
    {
        $utf16 = mb_convert_encoding($serialized, 'UTF-16LE', 'UTF-8');
        $len = intdiv(strlen($utf16), 2);
        if ($maxChars === null || $len <= $maxChars) {
            return $serialized;
        }
        $end = $maxChars;
        $lastCode = unpack('v', substr($utf16, ($end - 1) * 2, 2))[1] ?? 0;
        if ($lastCode >= 0xD800 && $lastCode <= 0xDBFF) {
            $end -= 1;
        }
        $prefix = mb_convert_encoding(substr($utf16, 0, $end * 2), 'UTF-8', 'UTF-16LE');

        return $prefix."\n\n[Truncated: {$end} of {$len} characters shown. The complete result is retained outside this conversation; call the tool again with a narrower range or smaller scope to read the rest.]";
    }
}
