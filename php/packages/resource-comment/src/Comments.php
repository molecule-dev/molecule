<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Database\Query\Builder;
use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Symfony\Component\HttpFoundation\Response;

final readonly class Comments
{
    public function __construct(private Session $session, private Bonds $bonds) {}

    private function missing(): JsonResponse
    {
        return response()->json(['error' => 'Not found.', 'errorKey' => 'resource.error.notFound'], 404);
    }

    private function allowed(Request $request, string $type, string $id, string $action = 'read'): bool
    {
        $policies = $this->bonds->getAll('comment-access');
        if (! $policies) {
            return $action !== 'moderate';
        }
        $policy = $policies[$type] ?? $policies['*'] ?? null;
        if (! is_callable($policy)) {
            return false;
        }
        if (! $request->attributes->has('userId')) {
            $this->session->resolve($request);
        }

        return (bool) $policy(['resourceType' => $type, 'resourceId' => $id, 'action' => $action, 'viewerId' => $request->attributes->get('userId')]);
    }

    private function validate(Request $request, bool $create): string|JsonResponse
    {
        $errors = [];
        $body = '';
        foreach ($create ? ['body' => 10000, 'parentId' => 0, 'authorName' => 120] : ['body' => 10000] as $name => $limit) {
            if ($name !== 'body' && ! $request->exists($name)) {
                continue;
            }
            $value = $request->input($name);
            if (! is_string($value)) {
                $type = match (true) {
                    ! $request->exists($name) => 'undefined',is_bool($value) => 'boolean',is_float($value) || is_int($value) => 'number',is_array($value) => array_is_list($value) ? 'array' : 'object',default => 'null'
                };
                $errors[] = "$name: Invalid input: expected string, received $type";

                continue;
            }
            if ($name === 'parentId') {
                if (! Str::isUuid($value)) {
                    $errors[] = 'parentId: Invalid UUID';
                }

                continue;
            }
            $trim = preg_replace('/^[\s\x{feff}]+|[\s\x{feff}]+$/u', '', $value) ?? '';
            if ($trim === '') {
                $errors[] = "$name: Too small: expected string to have >=1 characters";
            } elseif (strlen(mb_convert_encoding($trim, 'UTF-16LE', 'UTF-8')) > 2 * $limit) {
                $errors[] = "$name: Too big: expected string to have <=$limit characters";
            }
            if ($name === 'body') {
                $body = $trim;
            }
        }

        return $errors ? response()->json(['error' => implode(', ', $errors), 'errorKey' => 'comment.error.validationFailed'], 400) : $body;
    }

    private function record(string $id): ?\stdClass
    {
        return Str::isUuid($id) ? DB::table('comments')->where('id', $id)->first() : null;
    }

    public function create(Request $request, string $resourceType, string $resourceId): JsonResponse
    {
        $userId = $request->attributes->get('userId');
        $limiter = $this->bonds->get('rate-limit');
        if (is_object($limiter) && is_callable([$limiter, 'consume'])) {
            try {
                $result = $limiter->consume('resource:comment:create:actor:'.$userId);
            } catch (\Throwable) {
                $result = null;
            }
            if ($result && ! $result['allowed']) {
                return response()->json(['error' => 'Too many requests. Please try again later.', 'errorKey' => 'rateLimit.error.tooManyRequests'], 429, ['Retry-After' => (string) ($result['retryAfter'] ?? 1)]);
            }
        }
        $body = $this->validate($request, true);
        if (! is_string($body)) {
            return $body;
        }

        try {
            return response()->json($this->createComment($resourceType, $resourceId, $userId, ['body' => $body, 'parentId' => $request->input('parentId')]), 201);
        } catch (CommentResourceAccessError) {
            return $this->missing();
        }
    }

    /** @template T
     * @param \Closure():T $write
     * @return T */
    private function numbered(\Closure $write): mixed
    {
        for ($attempt = 0; ; $attempt++) {
            try {
                return DB::transaction($write, 5);
            } catch (UniqueConstraintViolationException $e) {
                if ($attempt >= 4) {
                    throw $e;
                }
            }
        }
    }

    private function allocate(string $commentId): int
    {
        $table = DB::table('comment_numbers');
        $existing = (clone $table)->where('commentId', $commentId)->value('number');
        if ($existing !== null) {
            return (int) $existing;
        }
        $number = (int) $table->max('number') + 1;
        $table->insert(compact('number', 'commentId'));

        return $number;
    }

    public function numberComment(string $commentId): int
    {
        return $this->numbered(fn () => $this->allocate($commentId));
    }

    /** @param list<string> $ids
     * @return array<string,int> */
    public function commentNumbers(array $ids): array
    {
        return DB::table('comment_numbers')->whereIn('commentId', $ids)->pluck('number', 'commentId')->map(static fn ($n) => (int) $n)->all();
    }

    public function getCommentByNumber(int $number): ?\stdClass
    {
        if ($number < 1) {
            return null;
        }
        $row = DB::table('comments')->join('comment_numbers', 'comment_numbers.commentId', '=', 'comments.id')->where('number', $number)->select('comments.*', 'comment_numbers.number')->first();

        return $row ? $this->withAuthors([$row])[0] : null;
    }

    /** @param list<\stdClass> $rows
     * @return list<\stdClass> */
    private function withAuthors(array $rows): array
    {
        $loader = $this->bonds->get('public-profiles');
        $ids = array_values(array_filter(array_column($rows, 'userId')));
        if (! $ids || ! is_callable($loader)) {
            return $rows;
        }
        try {
            $profiles = $loader($ids);
            foreach ($rows as $row) {
                if (isset($profiles[$row->userId])) {
                    $row->author = $profiles[$row->userId];
                }
            }
        } catch (\Throwable) {/* Optional public profiles may be unavailable. */
        }

        return $rows;
    }

    /** @param array{body:string,parentId?:?string,authorName?:?string} $data */
    public function createNumberedComment(string $resourceType, string $resourceId, ?string $userId, array $data): \stdClass
    {
        return $this->createComment($resourceType, $resourceId, $userId, $data);
    }

    /** @param array{body:string,parentId?:?string,authorName?:?string} $data */
    public function createComment(string $resourceType, string $resourceId, ?string $userId, array $data): \stdClass
    {
        $body = trim($data['body']);
        if ($body === '') {
            throw new \InvalidArgumentException('Comment body is required');
        }
        $authorName = $userId ? null : trim($data['authorName'] ?? '');
        if ($authorName === '') {
            throw new \InvalidArgumentException('Author name is required for guest comments');
        }
        $parentId = $data['parentId'] ?? null;

        return $this->numbered(function () use ($resourceType, $resourceId, $parentId, $userId, $body, $authorName) {
            $policies = $this->bonds->getAll('comment-access');
            $policy = $policies[$resourceType] ?? $policies['*'] ?? null;
            if ($policies && (! is_callable($policy) || ! $policy(compact('resourceType', 'resourceId') + ['action' => 'create', 'viewerId' => $userId]))) {
                throw new CommentResourceAccessError;
            }
            if ($parentId !== null && ! DB::table('comments')->where(compact('resourceType', 'resourceId') + ['id' => $parentId])->exists()) {
                throw new CommentResourceAccessError;
            }
            $id = (string) Str::uuid();
            $stamp = now()->utc()->format('Y-m-d\TH:i:s.v\Z');
            $row = compact('id', 'resourceType', 'resourceId', 'userId', 'body', 'parentId', 'authorName') + ['editedAt' => null, 'createdAt' => $stamp, 'updatedAt' => $stamp];
            DB::table('comments')->insert($row);

            return $this->withAuthors([(object) ($row + ['number' => $this->allocate($id)])])[0];
        });
    }

    public function count(Request $request, string $resourceType, string $resourceId): JsonResponse
    {
        if (! $this->allowed($request, $resourceType, $resourceId)) {
            return $this->missing();
        }

        return response()->json(['count' => DB::table('comments')->where(compact('resourceType', 'resourceId'))->count()]);
    }

    public function read(Request $request, string $id): JsonResponse
    {
        $row = $this->record($id);
        if (! $row || ! $this->allowed($request, $row->resourceType, $row->resourceId)) {
            return $this->missing();
        }

        return response()->json($this->withAuthors([$row])[0]);
    }

    /** @param 'asc'|'desc' $direction */
    private function page(Request $request, Builder $query, string $direction): JsonResponse
    {
        $limit = min(500, max(1, (int) $request->query('limit') ?: 20));
        $offset = max(0, (int) $request->query('offset'));
        $total = $query->count();
        $data = $query->leftJoin('comment_numbers', 'comment_numbers.commentId', '=', 'comments.id')->select('comments.*', 'comment_numbers.number')->orderBy('comments.createdAt', $direction)->limit($limit)->offset($offset)->get();
        $data = $this->withAuthors(array_values($data->all()));

        return response()->json(compact('data', 'total', 'limit', 'offset'));
    }

    public function list(Request $request, string $resourceType, string $resourceId): JsonResponse
    {
        if (! $this->allowed($request, $resourceType, $resourceId)) {
            return $this->missing();
        }

        return $this->page($request, DB::table('comments')->where(compact('resourceType', 'resourceId'))->whereNull('parentId'), 'desc');
    }

    public function replies(Request $request, string $id): JsonResponse
    {
        $parent = $this->record($id);
        if ($parent ? ! $this->allowed($request, $parent->resourceType, $parent->resourceId) : $this->bonds->getAll('comment-access')) {
            return $this->missing();
        }

        return $this->page($request, DB::table('comments')->where('parentId', Str::isUuid($id) ? $id : '00000000-0000-0000-0000-000000000000'), 'asc');
    }

    public function update(Request $request, string $id): JsonResponse
    {
        $body = $this->validate($request, false);
        if (! is_string($body)) {
            return $body;
        }
        $row = $this->record($id);
        if (! $row || $row->userId !== $request->attributes->get('userId')) {
            return $this->missing();
        }
        $edited = now()->utc();
        $updated = $edited->copy()->max(Carbon::parse($row->updatedAt)->addMillisecond());
        DB::table('comments')->where(['id' => $id, 'userId' => $row->userId])->update(['body' => $body, 'editedAt' => $edited->format('Y-m-d\TH:i:s.v\Z'), 'updatedAt' => $updated->utc()->format('Y-m-d\TH:i:s.v\Z')]);
        $record = $this->record($id);

        return $record ? response()->json($this->withAuthors([$record])[0]) : $this->missing();
    }

    public function delete(Request $request, string $id): Response
    {
        $row = $this->record($id);
        if (! $row || ($row->userId !== $request->attributes->get('userId') && ! $this->allowed($request, $row->resourceType, $row->resourceId, 'moderate'))) {
            return $this->missing();
        }
        DB::table('comments')->where('id', $id)->delete();

        return response()->noContent();
    }
}
