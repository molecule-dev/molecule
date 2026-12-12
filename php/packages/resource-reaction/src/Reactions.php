<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Symfony\Component\HttpFoundation\Response;

final class Reactions
{
    use ResourceActions;

    public function __construct(private readonly Session $session) {}

    public function handle(Request $request, string $resourceType, string $resourceId): Response
    {
        $method = $request->method();
        if ($method === 'GET') {
            $this->session->resolve($request);
        }
        $userId = $request->attributes->get('userId');
        $action = match ($method) {
            'POST' => 'create','DELETE' => 'delete',default => 'list'
        };
        $input = $request->json()->all();
        if ($action === 'create' && ($failure = $this->invalidFields('reaction', $input, ['type' => 50]))) {
            return $failure;
        }
        $perform = function () use ($action, $request, $userId, $resourceType, $resourceId, $input): Response {
            $policies = config('reactions.policies', []);
            $policy = $policies[$resourceType] ?? null;
            $context = ['action' => $action === 'create' ? 'create' : 'read', 'viewerId' => $userId] + compact('resourceType', 'resourceId');
            if ($policies && (! is_callable($policy) || ! $policy($context))) {
                return response()->json(['error' => 'Not found.', 'errorKey' => 'resource.error.notFound'], 404);
            }
            $query = DB::table('reactions')->where(compact('resourceType', 'resourceId'));
            if ($action === 'create') {
                return $this->add($query, compact('resourceType', 'resourceId', 'userId') + ['type' => $input['type']]);
            }
            if ($action === 'delete') {
                $type = $request->query('type');
                if (is_string($type) && $type !== '') {
                    $query->where('type', $type);
                }
                $query->where('userId', $userId)->delete();

                return response()->noContent();
            }
            $counts = $userReactions = [];
            $total = 0;
            // Preserve insertion order when the SQLite planner selects the unique user index.
            $query->orderBy(DB::connection()->getDriverName() === 'sqlite' ? 'rowid' : 'createdAt');
            foreach ($query->get() as $row) {
                $total++;
                $counts[$row->type] = ($counts[$row->type] ?? 0) + 1;
                if ($userId && $row->userId === $userId) {
                    $userReactions[] = $row->type;
                }
            }

            return response()->json(['total' => $total, 'counts' => (object) $counts, 'userReactions' => $userReactions]);
        };
        try {
            return $action === 'create' ? DB::transaction($perform) : $perform();
        } catch (\Throwable) {
            return $this->failure('reaction', $action, match ($action) {
                'list' => 'get reactions','delete' => 'remove reaction',default => 'add reaction'
            });
        }
    }
}
