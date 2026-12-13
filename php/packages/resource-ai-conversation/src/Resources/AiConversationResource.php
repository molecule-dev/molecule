<?php

declare(strict_types=1);

namespace Molecule\Resources;

use DateTimeImmutable;
use DateTimeZone;
use Illuminate\Database\Connection;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Molecule\Bonds;
use Molecule\Core\AI;
use Molecule\Core\Database;
use Molecule\Core\DataStore;
use Molecule\Core\I18n;
use PDO;
use Symfony\Component\HttpFoundation\Response;
use Throwable;

/**
 * Per-project AI chat conversation persistence and SSE streaming handlers (`@molecule/api-resource-ai-conversation`).
 */
final readonly class AiConversationResource
{
    public const string TABLE = 'conversations';

    public const string PROJECTS_TABLE = 'projects';

    private Database $database;

    private I18n $i18n;

    private AI $ai;

    public function __construct(private Bonds $bonds, ?I18n $i18n = null)
    {
        $this->database = new Database($bonds);
        $this->i18n = $i18n ?? new I18n($bonds);
        $this->ai = new AI($bonds);
    }

    public static function schemaSql(): string
    {
        return <<<'SQL'
CREATE TABLE IF NOT EXISTS "conversations" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "projectId" TEXT NOT NULL,
  "messages" TEXT NOT NULL DEFAULT '[]',
  "aiContext" TEXT NOT NULL DEFAULT '{}',
  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "conversations_projectId_index" ON "conversations" ("projectId");
SQL;
    }

    public static function installSchema(PDO|Connection $db): void
    {
        $pdo = $db instanceof Connection ? $db->getPdo() : $db;
        foreach (array_filter(array_map('trim', explode(';', self::schemaSql()))) as $statement) {
            $pdo->exec($statement);
        }
    }

    /** @return list<array{method:string,path:string,handler:string,middlewares:list<string>}> */
    public static function routes(): array
    {
        return [
            ['method' => 'post', 'path' => '/projects/:projectId/chat', 'handler' => 'chat', 'middlewares' => ['authUser', 'rateLimitChat']],
            ['method' => 'get', 'path' => '/projects/:projectId/chat', 'handler' => 'history', 'middlewares' => ['authUser']],
            ['method' => 'delete', 'path' => '/projects/:projectId/chat', 'handler' => 'clear', 'middlewares' => ['authUser']],
        ];
    }

    /**
     * Decode JSONB columns stored as strings by SQLite or arrays by PostgreSQL.
     *
     * @param  array<string,mixed>  $row
     * @return array{id:string,projectId:string,messages:list<array<string,mixed>>,aiContext:array<string,mixed>,createdAt:string,updatedAt:string}
     */
    public static function decodeConversation(array $row): array
    {
        $rawMessages = self::decodeJson($row['messages'] ?? null);
        $messages = is_array($rawMessages) && array_is_list($rawMessages) ? $rawMessages : [];
        $rawContext = self::decodeJson($row['aiContext'] ?? null);
        $aiContext = is_array($rawContext) && ($rawContext === [] || ! array_is_list($rawContext)) ? $rawContext : [];

        return [
            'id' => (string) ($row['id'] ?? ''),
            'projectId' => (string) ($row['projectId'] ?? ''),
            'messages' => $messages,
            'aiContext' => $aiContext,
            'createdAt' => (string) ($row['createdAt'] ?? ''),
            'updatedAt' => (string) ($row['updatedAt'] ?? ''),
        ];
    }

    /**
     * Map a chat attachment to an AI provider ContentBlock.
     *
     * @param  array{mediaType:string,data:string,filename?:?string}  $att
     * @return array<string,mixed>
     */
    public static function attachmentToBlock(array $att): array
    {
        $mediaType = $att['mediaType'];
        if (str_starts_with($mediaType, 'image/')) {
            return ['type' => 'image', 'mediaType' => $mediaType, 'data' => $att['data']];
        }
        if ($mediaType === 'application/pdf') {
            $block = ['type' => 'document', 'mediaType' => $mediaType, 'data' => $att['data']];
            if (isset($att['filename'])) {
                $block['filename'] = $att['filename'];
            }

            return $block;
        }
        if (str_starts_with($mediaType, 'audio/')) {
            return ['type' => 'audio', 'mediaType' => $mediaType, 'data' => $att['data']];
        }
        if (str_starts_with($mediaType, 'video/')) {
            return ['type' => 'video', 'mediaType' => $mediaType, 'data' => $att['data']];
        }

        return ['type' => 'text', 'text' => '[Unsupported attachment: '.($att['filename'] ?? $mediaType).']'];
    }

    /**
     * @return array{id:string,projectId:string,messages:list<array<string,mixed>>,aiContext:array<string,mixed>,createdAt:string,updatedAt:string}|null
     */
    public function findConversation(string $projectId): ?array
    {
        $where = [['field' => 'projectId', 'operator' => '=', 'value' => $projectId]];
        $rows = $this->store()->findMany(self::TABLE, [
            'where' => $where,
            'orderBy' => [
                ['field' => 'createdAt', 'direction' => 'asc'],
                ['field' => 'id', 'direction' => 'asc'],
            ],
            'limit' => 1,
        ]);

        return $rows !== [] ? self::decodeConversation($rows[0]) : null;
    }

    /**
     * @return array{id:string,projectId:string,messages:list<array<string,mixed>>,aiContext:array<string,mixed>,createdAt:string,updatedAt:string}|null
     */
    public function findConversationById(string $projectId, string $id): ?array
    {
        $row = $this->store()->findOne(self::TABLE, [
            ['field' => 'id', 'operator' => '=', 'value' => $id],
            ['field' => 'projectId', 'operator' => '=', 'value' => $projectId],
        ]);

        return $row !== null ? self::decodeConversation($row) : null;
    }

    /**
     * Verify caller authentication and project ownership (401/403).
     *
     * @return array{ok:bool,status?:int,body?:array{error:string,errorKey:string},project?:array<string,mixed>}
     */
    public function ensureProjectAccess(string $projectId, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return [
                'ok' => false,
                'status' => 401,
                'body' => [
                    'error' => $this->i18n->t('conversation.error.unauthorized', null, ['defaultValue' => 'Unauthorized']),
                    'errorKey' => 'conversation.error.unauthorized',
                ],
            ];
        }

        try {
            $project = $this->store()->findOne(self::PROJECTS_TABLE, [
                ['field' => 'id', 'operator' => '=', 'value' => $projectId],
                ['field' => 'userId', 'operator' => '=', 'value' => $userId],
            ]);
            if ($project !== null) {
                return ['ok' => true, 'project' => $project];
            }
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to authorize conversation project access', ['projectId' => $projectId, 'error' => $error]);
        }

        return [
            'ok' => false,
            'status' => 403,
            'body' => [
                'error' => $this->i18n->t('conversation.error.forbidden', null, ['defaultValue' => 'Access denied']),
                'errorKey' => 'conversation.error.forbidden',
            ],
        ];
    }

    /**
     * Send a message and stream AI events as SSE.
     *
     * @param  array<string,mixed>  $input
     * @return array{status:int,body:mixed,headers?:array<string,string>,events?:list<array<string,mixed>>}
     */
    public function chat(string $projectId, ?string $userId, array $input): array
    {
        $auth = $this->ensureProjectAccess($projectId, $userId);
        if (! $auth['ok']) {
            return ['status' => $auth['status'] ?? 403, 'body' => $auth['body'] ?? []];
        }

        $message = $input['message'] ?? null;
        $model = $input['model'] ?? null;
        $attachments = $input['attachments'] ?? null;
        $invalidAttachments = false;
        if (array_key_exists('attachments', $input) && $attachments !== null) {
            if (! is_array($attachments) || ! array_is_list($attachments)) {
                $invalidAttachments = true;
            } else {
                foreach ($attachments as $att) {
                    if (
                        ! is_array($att)
                        || ! is_string($att['mediaType'] ?? null)
                        || ! is_string($att['data'] ?? null)
                        || (array_key_exists('filename', $att) && $att['filename'] !== null && ! is_string($att['filename']))
                    ) {
                        $invalidAttachments = true;
                        break;
                    }
                }
            }
        }

        if (
            ! is_string($message)
            || $message === ''
            || (array_key_exists('model', $input) && $model !== null && ! is_string($model))
            || $invalidAttachments
        ) {
            return [
                'status' => 400,
                'body' => [
                    'error' => $this->i18n->t('conversation.error.messageRequired', null, ['defaultValue' => 'message is required']),
                    'errorKey' => 'conversation.error.messageRequired',
                ],
            ];
        }

        $now = self::isoNow();
        $userMessage = [
            'role' => 'user',
            'content' => $message,
            'timestamp' => $now,
        ];

        $conversation = $this->withProjectConversation($projectId, function () use ($projectId, $userMessage, $now): array {
            $current = $this->findConversation($projectId);
            if ($current === null) {
                $result = $this->store()->create(self::TABLE, [
                    'projectId' => $projectId,
                    'messages' => json_encode([$userMessage], JSON_THROW_ON_ERROR),
                    'aiContext' => '{}',
                    'createdAt' => $now,
                    'updatedAt' => $now,
                ]);

                return self::decodeConversation($result['data'] ?? []);
            }
            $messages = [...$current['messages'], $userMessage];
            $this->store()->updateById(self::TABLE, $current['id'], [
                'messages' => json_encode($messages, JSON_THROW_ON_ERROR),
                'updatedAt' => $now,
            ]);
            $current['messages'] = $messages;

            return $current;
        });

        $this->track('conversation.message_sent', [
            'projectId' => $projectId,
            'conversationId' => $conversation['id'],
        ]);

        $headers = [
            'Content-Type' => 'text/event-stream',
            'Cache-Control' => 'no-cache',
            'X-Accel-Buffering' => 'no',
            'Connection' => 'keep-alive',
        ];
        $events = [
            ['type' => 'conversation', 'id' => $conversation['id']],
        ];

        $aiProvider = $this->ai->getProvider();
        if ($aiProvider === null || ! is_callable([$aiProvider, 'chat'])) {
            $this->bonds->getLogger()->warn('AI provider not configured');
            $events[] = [
                'type' => 'error',
                'message' => $this->i18n->t('conversation.error.aiNotConfigured', null, ['defaultValue' => 'AI provider not configured']),
                'errorKey' => 'conversation.error.aiNotConfigured',
            ];
            $events[] = ['type' => 'done'];

            return [
                'status' => 200,
                'headers' => $headers,
                'events' => $events,
                'body' => self::encodeSse($events),
            ];
        }

        $aiMessages = [];
        foreach ($conversation['messages'] as $m) {
            $aiMessages[] = [
                'role' => (string) ($m['role'] ?? 'user'),
                'content' => $m['content'] ?? '',
            ];
        }
        if (is_array($attachments) && $attachments !== [] && $aiMessages !== []) {
            $lastIdx = count($aiMessages) - 1;
            $blocks = [];
            $lastContent = $aiMessages[$lastIdx]['content'];
            if (is_string($lastContent) && $lastContent !== '') {
                $blocks[] = ['type' => 'text', 'text' => $lastContent];
            }
            foreach ($attachments as $att) {
                if (is_array($att)) {
                    /** @var array{mediaType:string,data:string,filename?:?string} $att */
                    $blocks[] = self::attachmentToBlock($att);
                }
            }
            $aiMessages[$lastIdx]['content'] = $blocks;
        }

        $chatParams = [
            'messages' => $aiMessages,
            'stream' => true,
        ];
        if (isset($conversation['aiContext']['system']) && is_string($conversation['aiContext']['system'])) {
            $chatParams['system'] = $conversation['aiContext']['system'];
        }
        if (is_string($model) && $model !== '') {
            $chatParams['model'] = $model;
        }

        $assistantText = '';
        $toolCalls = [];
        $inputTokens = 0;
        $outputTokens = 0;

        try {
            /** @var iterable<array<string,mixed>> $stream */
            $stream = $aiProvider->chat($chatParams);
            foreach ($stream as $event) {
                $type = (string) ($event['type'] ?? '');
                if ($type === 'text') {
                    $assistantText .= (string) ($event['content'] ?? '');
                    $events[] = $event;
                } elseif ($type === 'tool_use') {
                    $toolCalls[] = [
                        'id' => (string) ($event['id'] ?? ''),
                        'name' => (string) ($event['name'] ?? ''),
                        'input' => $event['input'] ?? null,
                    ];
                    $events[] = $event;
                } elseif ($type === 'usage' || $type === 'done') {
                    $usage = $event['usage'] ?? null;
                    if (is_array($usage)) {
                        $inputTokens = (int) ($usage['inputTokens'] ?? 0);
                        $outputTokens = (int) ($usage['outputTokens'] ?? 0);
                    }
                    if ($type === 'done') {
                        $events[] = $event;
                    }
                } elseif ($type === 'error') {
                    $events[] = $event;
                }
            }
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('AI streaming error', [
                'conversationId' => $conversation['id'],
                'errorType' => $error::class,
            ]);
            $this->track('conversation.ai_error', ['conversationId' => $conversation['id']]);
            $events[] = [
                'type' => 'error',
                'message' => $this->i18n->t('conversation.error.streamError', null, ['defaultValue' => 'AI streaming error']),
                'errorKey' => 'conversation.error.streamError',
            ];
        }

        if ($inputTokens > 0 || $outputTokens > 0) {
            $this->track('conversation.ai_response', [
                'projectId' => $projectId,
                'conversationId' => $conversation['id'],
                'model' => $model,
                'inputTokens' => $inputTokens,
                'outputTokens' => $outputTokens,
                'toolCallCount' => count($toolCalls),
            ]);
        }

        if ($assistantText !== '' || $toolCalls !== []) {
            $assistantMessage = [
                'role' => 'assistant',
                'content' => $assistantText,
                'timestamp' => self::isoNow(),
            ];
            if ($toolCalls !== []) {
                $assistantMessage['toolCalls'] = $toolCalls;
            }
            $this->withProjectConversation($projectId, function () use ($projectId, $conversation, $assistantMessage): void {
                $current = $this->findConversationById($projectId, $conversation['id']) ?? $conversation;
                $this->store()->updateById(self::TABLE, $current['id'], [
                    'messages' => json_encode([...$current['messages'], $assistantMessage], JSON_THROW_ON_ERROR),
                    'updatedAt' => self::isoNow(),
                ]);
            });
        }

        $events[] = ['type' => 'done'];

        return [
            'status' => 200,
            'headers' => $headers,
            'events' => $events,
            'body' => self::encodeSse($events),
        ];
    }

    /** @return array{status:int,body:mixed} */
    public function history(string $projectId, ?string $userId): array
    {
        $auth = $this->ensureProjectAccess($projectId, $userId);
        if (! $auth['ok']) {
            return ['status' => $auth['status'] ?? 403, 'body' => $auth['body'] ?? []];
        }

        try {
            $conversation = $this->findConversation($projectId);

            return ['status' => 200, 'body' => ['messages' => $conversation !== null ? $conversation['messages'] : []]];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to load conversation history', ['projectId' => $projectId, 'error' => $error]);

            return [
                'status' => 500,
                'body' => [
                    'error' => $this->i18n->t('conversation.error.historyFailed', null, ['defaultValue' => 'Failed to load conversation history']),
                    'errorKey' => 'conversation.error.historyFailed',
                ],
            ];
        }
    }

    /** @return array{status:int,body:mixed} */
    public function read(string $projectId, ?string $userId): array
    {
        $auth = $this->ensureProjectAccess($projectId, $userId);
        if (! $auth['ok']) {
            return ['status' => $auth['status'] ?? 403, 'body' => $auth['body'] ?? []];
        }

        try {
            $conversation = $this->findConversation($projectId);
            if ($conversation === null) {
                return [
                    'status' => 404,
                    'body' => [
                        'error' => $this->i18n->t('conversation.error.notFound', null, ['defaultValue' => 'No conversation found']),
                        'errorKey' => 'conversation.error.notFound',
                    ],
                ];
            }

            return ['status' => 200, 'body' => $conversation];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to read conversation', ['projectId' => $projectId, 'error' => $error]);

            return [
                'status' => 500,
                'body' => [
                    'error' => $this->i18n->t('conversation.error.readFailed', null, ['defaultValue' => 'Failed to read conversation']),
                    'errorKey' => 'conversation.error.readFailed',
                ],
            ];
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{status:int,body:mixed}
     */
    public function update(string $projectId, ?string $userId, array $body): array
    {
        $auth = $this->ensureProjectAccess($projectId, $userId);
        if (! $auth['ok']) {
            return ['status' => $auth['status'] ?? 403, 'body' => $auth['body'] ?? []];
        }

        $hasContext = array_key_exists('aiContext', $body);
        $aiContext = $body['aiContext'] ?? null;
        if ($hasContext && (! is_array($aiContext) || ($aiContext !== [] && array_is_list($aiContext)))) {
            return [
                'status' => 400,
                'body' => ['error' => 'Invalid AI context', 'errorKey' => 'conversation.error.invalidContext'],
            ];
        }

        try {
            $conversation = $this->withProjectConversation($projectId, function () use ($projectId, $hasContext, $aiContext): ?array {
                $current = $this->findConversation($projectId);
                if ($current === null) {
                    return null;
                }
                $patch = ['updatedAt' => self::isoNow()];
                if ($hasContext) {
                    $patch['aiContext'] = json_encode($aiContext === [] ? (object) [] : $aiContext, JSON_THROW_ON_ERROR);
                }
                $result = $this->store()->updateById(self::TABLE, $current['id'], $patch);

                return $result['data'] !== null ? self::decodeConversation($result['data']) : null;
            });

            if ($conversation === null) {
                return [
                    'status' => 404,
                    'body' => [
                        'error' => $this->i18n->t('conversation.error.notFound', null, ['defaultValue' => 'No conversation found']),
                        'errorKey' => 'conversation.error.notFound',
                    ],
                ];
            }

            $this->track('conversation.context_updated', [
                'projectId' => $projectId,
                'conversationId' => $conversation['id'],
            ]);

            return ['status' => 200, 'body' => $conversation];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to update conversation', ['projectId' => $projectId, 'error' => $error]);

            return [
                'status' => 500,
                'body' => [
                    'error' => $this->i18n->t('conversation.error.updateFailed', null, ['defaultValue' => 'Failed to update conversation']),
                    'errorKey' => 'conversation.error.updateFailed',
                ],
            ];
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:mixed}
     */
    public function clear(string $projectId, ?string $userId, array $query = []): array
    {
        $auth = $this->ensureProjectAccess($projectId, $userId);
        if (! $auth['ok']) {
            return ['status' => $auth['status'] ?? 403, 'body' => $auth['body'] ?? []];
        }

        $raw = $query['conversationId'] ?? null;
        $requested = is_string($raw) && $raw !== '' ? $raw : null;
        if ($requested !== null && $this->database->hasPool() && preg_match('/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i', $requested) !== 1) {
            return ['status' => 204, 'body' => null];
        }

        try {
            $selection = $this->withProjectConversation($projectId, function () use ($projectId, $requested): array {
                if ($requested !== null) {
                    $conversation = $this->store()->findOne(self::TABLE, [
                        ['field' => 'id', 'operator' => '=', 'value' => $requested],
                        ['field' => 'projectId', 'operator' => '=', 'value' => $projectId],
                    ]);
                } else {
                    $candidates = $this->store()->findMany(self::TABLE, [
                        'where' => [['field' => 'projectId', 'operator' => '=', 'value' => $projectId]],
                        'limit' => 2,
                    ]);
                    if (count($candidates) > 1) {
                        return ['ambiguous' => true, 'conversation' => null];
                    }
                    $conversation = $candidates[0] ?? null;
                }
                if ($conversation !== null) {
                    $this->store()->deleteById(self::TABLE, (string) $conversation['id']);
                }

                return ['ambiguous' => false, 'conversation' => $conversation];
            });

            if ($selection['ambiguous']) {
                return [
                    'status' => 400,
                    'body' => [
                        'error' => $this->i18n->t('conversation.error.idRequired', null, [
                            'defaultValue' => 'conversationId is required when the project has more than one conversation',
                        ]),
                        'errorKey' => 'conversation.error.idRequired',
                    ],
                ];
            }

            if ($selection['conversation'] !== null) {
                $this->track('conversation.cleared', [
                    'projectId' => $projectId,
                    'conversationId' => (string) $selection['conversation']['id'],
                ]);
            }

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to clear conversation', ['projectId' => $projectId, 'error' => $error]);

            return [
                'status' => 500,
                'body' => [
                    'error' => $this->i18n->t('conversation.error.clearFailed', null, ['defaultValue' => 'Failed to clear conversation']),
                    'errorKey' => 'conversation.error.clearFailed',
                ],
            ];
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:mixed,headers?:array<string,string>,events?:list<array<string,mixed>>}
     */
    public function dispatch(string $method, string $path, array $body = [], array $query = [], ?string $userId = null): array
    {
        $upper = strtoupper($method);
        $trimmed = rtrim($path, '/');

        if (preg_match('#^/projects/([^/]+)/chat$#', $trimmed, $m) === 1) {
            $projectId = rawurldecode($m[1]);

            return match ($upper) {
                'POST' => $this->chat($projectId, $userId, $body),
                'GET' => $this->history($projectId, $userId),
                'PUT', 'PATCH' => $this->update($projectId, $userId, $body),
                'DELETE' => $this->clear($projectId, $userId, $query),
                default => ['status' => 405, 'body' => ['error' => 'Method not allowed']],
            };
        }

        return ['status' => 404, 'body' => ['error' => 'Not found.', 'errorKey' => 'resource.error.notFound']];
    }

    public function handle(Request $request): Response
    {
        $body = [];
        $content = $request->getContent();
        if ($content !== '') {
            $decoded = json_decode($content, true);
            if (is_array($decoded)) {
                $body = $decoded;
            }
        }
        $userId = $request->attributes->get('userId');
        $result = $this->dispatch(
            $request->method(),
            $request->getPathInfo(),
            $body,
            $request->query->all(),
            is_string($userId) && $userId !== '' ? $userId : null,
        );
        if ($result['status'] === 204) {
            return new Response('', 204);
        }
        if (isset($result['headers']['Content-Type']) && $result['headers']['Content-Type'] === 'text/event-stream') {
            return new Response((string) $result['body'], $result['status'], $result['headers']);
        }

        return new JsonResponse($result['body'], $result['status'], $result['headers'] ?? []);
    }

    /**
     * @template T
     *
     * @param  callable():T  $work
     * @return T
     */
    private function withProjectConversation(string $projectId, callable $work): mixed
    {
        if (! $this->database->hasPool()) {
            return $work();
        }

        return $this->database->transaction(function (Database $db) use ($projectId, $work) {
            $db->query('UPDATE "projects" SET "updatedAt" = "updatedAt" WHERE "id" = ?', [$projectId]);

            return $work();
        });
    }

    /** @param array<string,mixed> $properties */
    private function track(string $name, array $properties): void
    {
        try {
            $this->bonds->getAnalytics()->track(['name' => $name, 'properties' => $properties]);
        } catch (Throwable) {
            // Analytics failures never abort conversation operations.
        }
    }

    private function store(): DataStore
    {
        return $this->database->getStore();
    }

    private static function decodeJson(mixed $value): mixed
    {
        if (! is_string($value)) {
            return $value;
        }
        try {
            return json_decode($value, true, flags: JSON_THROW_ON_ERROR);
        } catch (Throwable) {
            return null;
        }
    }

    /** @param list<array<string,mixed>> $events */
    private static function encodeSse(array $events): string
    {
        $out = '';
        foreach ($events as $event) {
            $out .= 'data: '.json_encode($event, JSON_THROW_ON_ERROR)."\n\n";
        }

        return $out;
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
