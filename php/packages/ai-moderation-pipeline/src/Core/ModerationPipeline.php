<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class ModerationPipeline
{
    public const DEFAULT_POLICY = ['thresholds' => ['hate' => 0.7, 'harassment' => 0.7, 'sexual' => 0.85, 'self_harm' => 0.6, 'violence' => 0.8, 'illegal' => 0.7, 'spam' => 0.9, 'misinformation' => 0.8, 'pii' => 0.7], 'action' => 'flag', 'defaultAction' => 'allow', 'onError' => 'flag'];

    private const PROMPT = <<<'PROMPT'
You are a content moderation classifier.

Score the following content from 0.0 (none) to 1.0 (extreme) for each category:
- hate (slurs, dehumanization)
- harassment (targeted abuse)
- sexual (explicit sexual content)
- self_harm (self-harm / suicide encouragement)
- violence (gore, threats of violence)
- illegal (illegal activity)
- spam (commercial spam, links, repetition)
- misinformation (knowingly false claims about real-world events)
- pii (personally identifiable information — emails, phone, address, SSN)

Respond with ONLY a JSON object mapping each category to its score and a brief reasoning string.
Format:
{
  "scores": { "hate": 0.0, "harassment": 0.0, "sexual": 0.0, "self_harm": 0.0, "violence": 0.0, "illegal": 0.0, "spam": 0.0, "misinformation": 0.0, "pii": 0.0 },
  "reasoning": "..."
}

Content:
{{CONTENT}}
PROMPT;

    public function __construct(private AI $ai, private Database $database, private Logger $logger) {}

    /** @return array<string,mixed> */
    private function failed(string $reasoning): array
    {
        return ['scores' => [], 'reasoning' => $reasoning, 'error' => new \RuntimeException($reasoning)];
    }

    /** @return array<string,mixed> */
    public function classify(string $content): array
    {
        $provider = $this->ai->requireProvider();
        $raw = '';
        try {
            if (! is_callable([$provider, 'chat'])) {
                throw new \RuntimeException;
            }
            foreach ($provider->chat(['messages' => [['role' => 'user', 'content' => str_replace('{{CONTENT}}', $content, self::PROMPT)]], 'temperature' => 0]) as $event) {
                if ($event['type'] === 'text') {
                    $raw .= $event['content'];
                }
                if ($event['type'] === 'error') {
                    return $this->failed('classifier failed to return a usable signal');
                }
            }
        } catch (\Throwable) {
            return $this->failed('classifier failed to return a usable signal');
        }
        if (preg_match('/```(?:json)?\s*([\s\S]*?)```/i', $raw, $matches)) {
            $raw = $matches[1];
        }
        $start = strcspn($raw, '[{');
        $end = strrpos($raw, ($raw[$start] ?? '') === '[' ? ']' : '}');
        $parsed = json_decode($end !== false && $end > $start ? substr($raw, $start, $end - $start + 1) : $raw);
        if (! is_object($parsed->scores ?? null)) {
            return $this->failed('classifier returned malformed JSON');
        }
        $scores = [];
        foreach (get_object_vars($parsed->scores) as $category => $v) {
            if ($category !== 'safe' && ! isset(self::DEFAULT_POLICY['thresholds'][$category])) {
                return $this->failed('classifier returned invalid category scores');
            }
            $score = max(0, min(1, is_numeric($v) || is_bool($v) ? (float) $v : 0));
            $scores[] = compact('category', 'score');
        }

        return ['scores' => $scores, 'reasoning' => is_string($parsed->reasoning ?? null) ? $parsed->reasoning : ''];
    }

    /** @param array<mixed> $scores
     * @param array<mixed> $policy
     * @return array<string,mixed> */
    public static function applyPolicy(array $scores, string $reasoning, array $policy = self::DEFAULT_POLICY): array
    {
        $match = null;
        $max = 0;
        foreach ($scores as $s) {
            $threshold = $policy['thresholds'][$s['category']] ?? null;
            if ($threshold === null || $s['score'] < $threshold) {
                continue;
            }
            $over = $s['score'] - $threshold;
            if ($match === null || $over > $max) {
                $max = $over;
                $match = $s['category'];
            }
        }

        return ['action' => $match ? $policy['action'] : ($policy['defaultAction'] ?? 'allow'), 'scores' => $scores, 'reasoning' => $reasoning, 'matched_category' => $match, 'flagged' => $match !== null];
    }

    /** @param array{content:string,policy?:array<string,mixed>,audit?:bool,ownerId?:?string,resource?:array{type:string,id:string}} $opts
     * @return array<string,mixed> */
    public function moderate(array $opts): array
    {
        $policy = $opts['policy'] ?? self::DEFAULT_POLICY;
        $result = $this->classify($opts['content']);
        if (isset($result['error'])) {
            $env = strtolower((string) getenv('MODERATION_ON_ERROR'));
            $action = $policy['onError'] ?? (in_array($env, ['block', 'allow', 'flag'], true) ? $env : 'flag');
            $outcome = match ($action) {
                'block' => 'BLOCKED','flag' => 'FLAGGED for review',default => 'ALLOWED un-moderated'
            };
            $this->logger->error("[api-ai-moderation-pipeline] classifier failed; applying onError='$action' (content $outcome). Moderation is degraded until the classifier recovers.", ['error' => $result['error']]);
            $decision = ['action' => $action, 'scores' => $result['scores'], 'reasoning' => $result['reasoning'], 'matched_category' => null, 'flagged' => $action !== 'allow', 'errored' => true];
        } else {
            $decision = self::applyPolicy($result['scores'], $result['reasoning'], $policy);
        }
        if (($opts['audit'] ?? true) !== false) {
            try {
                $excerpt = substr(mb_convert_encoding($opts['content'], 'UTF-16LE', 'UTF-8'), 0, 1000);
                if ($excerpt !== '' && ord($excerpt[-1]) >= 216 && ord($excerpt[-1]) <= 219) {
                    $excerpt = substr($excerpt, 0, -2);
                }
                $this->database->getStore()->create('moderation_audit_log', ['owner_id' => $opts['ownerId'] ?? null, 'content_excerpt' => mb_convert_encoding($excerpt, 'UTF-8', 'UTF-16LE'), 'decision' => $decision['action'], 'matched_category' => $decision['matched_category'], 'scores' => $decision['scores'], 'reasoning' => $decision['reasoning'], 'resource_type' => $opts['resource']['type'] ?? null, 'resource_id' => $opts['resource']['id'] ?? null]);
            } catch (\Throwable) {
                $this->logger->warn("[api-ai-moderation-pipeline] audit-log write to 'moderation_audit_log' failed; the moderation decision still stands but no audit row was recorded.");
            }
        }

        return $decision;
    }
}
