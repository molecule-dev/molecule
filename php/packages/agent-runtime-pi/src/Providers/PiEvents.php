<?php

declare(strict_types=1);

namespace Molecule\Providers;

final class PiEvents
{
    /** @return list<string> */
    public static function splitJsonlRecords(string $text): array
    {
        $out = [];
        foreach (explode("\n", $text) as $raw) {
            $record = str_ends_with($raw, "\r") ? substr($raw, 0, -1) : $raw;
            if (trim($record) !== '') {
                $out[] = $record;
            }
        }

        return $out;
    }

    /** @return array<string,mixed> */
    public static function summarizePiEvents(string $stdout): array
    {
        $summary = [
            'sawSessionHeader' => false,
            'settled' => false,
            'lastText' => '',
            'answeredBy' => [],
            'lines' => [],
            'unparsed' => 0,
        ];
        $records = self::splitJsonlRecords($stdout);
        foreach ($records as $index => $record) {
            $event = json_decode($record, true);
            if (! is_array($event)) {
                $summary['unparsed']++;

                continue;
            }
            switch ($event['type'] ?? null) {
                case 'session':
                    if ($index === 0) {
                        $summary['sawSessionHeader'] = true;
                    }
                    break;
                case 'agent_settled':
                    $summary['settled'] = true;
                    break;
                case 'message_end':
                    $message = $event['message'] ?? null;
                    if (! is_array($message) || ($message['role'] ?? null) !== 'assistant') {
                        break;
                    }
                    if (is_array($message['usage'] ?? null)) {
                        $summary['usage'] = self::addUsage($summary['usage'] ?? null, $message['usage']);
                    }
                    if (array_key_exists('stopReason', $message)) {
                        $summary['lastStopReason'] = $message['stopReason'];
                    } else {
                        unset($summary['lastStopReason']);
                    }
                    if (array_key_exists('errorMessage', $message)) {
                        $summary['lastErrorMessage'] = $message['errorMessage'];
                    } else {
                        unset($summary['lastErrorMessage']);
                    }
                    $texts = [];
                    foreach (is_array($message['content'] ?? null) ? $message['content'] : [] as $block) {
                        if (is_array($block) && ($block['type'] ?? null) === 'text' && is_string($block['text'] ?? null)) {
                            $texts[] = $block['text'];
                        }
                    }
                    $summary['lastText'] = implode("\n\n", $texts);
                    if (! empty($message['provider']) && ! empty($message['model'])) {
                        $who = $message['provider'].'/'.$message['model'];
                        if (! in_array($who, $summary['answeredBy'], true)) {
                            $summary['answeredBy'][] = $who;
                        }
                    }
                    if (($message['stopReason'] ?? null) === 'error' || ($message['stopReason'] ?? null) === 'aborted') {
                        $summary['lines'][] = '[pi] assistant '.$message['stopReason'].': '.($message['errorMessage'] ?? '');
                    }
                    break;
                case 'tool_execution_start':
                    $args = is_array($event['args'] ?? null) ? $event['args'] : [];
                    $detail = is_string($args['command'] ?? null) ? $args['command'] : (is_string($args['path'] ?? null) ? $args['path'] : '');
                    $summary['lines'][] = mb_substr(rtrim('[pi] '.($event['toolName'] ?? '').' '.$detail), 0, 300);
                    break;
                case 'tool_execution_end':
                    if (($event['isError'] ?? false) === true) {
                        $summary['lines'][] = '[pi] '.($event['toolName'] ?? '').' failed';
                    }
                    break;
                case 'compaction_end':
                    $result = is_array($event['result'] ?? null) ? $event['result'] : [];
                    if (is_array($result['usage'] ?? null)) {
                        $summary['usage'] = self::addUsage($summary['usage'] ?? null, $result['usage']);
                    }
                    $summary['lines'][] = '[pi] context compacted ('.($event['reason'] ?? '').')';
                    break;
                case 'auto_retry_start':
                    $summary['lines'][] = '[pi] retry '.($event['attempt'] ?? '').'/'.($event['maxAttempts'] ?? '').': '.($event['errorMessage'] ?? '');
                    break;
                case 'auto_retry_end':
                    if (($event['success'] ?? null) === false) {
                        $summary['retryFailure'] = (string) ($event['finalError'] ?? 'retries exhausted');
                        $summary['lines'][] = '[pi] retries exhausted: '.$summary['retryFailure'];
                    } else {
                        unset($summary['retryFailure']);
                    }
                    break;
            }
        }

        return $summary;
    }

    /**
     * @param  array<string,int>|null  $total
     * @param  array<string,mixed>  $u
     * @return array<string,int>
     */
    private static function addUsage(?array $total, array $u): array
    {
        $next = $total ?? ['inputTokens' => 0, 'outputTokens' => 0, 'cacheReadTokens' => 0, 'cacheCreationTokens' => 0];
        $next['inputTokens'] += (int) ($u['input'] ?? 0);
        $next['outputTokens'] += (int) ($u['output'] ?? 0);
        $next['cacheReadTokens'] += (int) ($u['cacheRead'] ?? 0);
        $next['cacheCreationTokens'] += (int) ($u['cacheWrite'] ?? 0);

        return $next;
    }
}
