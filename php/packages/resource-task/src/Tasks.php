<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Database\Query\Builder;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Molecule\Middleware\InvalidFields;
use Molecule\Middleware\Validation;
use Symfony\Component\HttpFoundation\Response;

final class Tasks
{
    public function __construct(private readonly Session $session, private readonly TaskInput $input) {}

    private function owned(string $owner): Builder
    {
        return DB::table('tasks')->where('owner_id', $owner);
    }

    /** @return array<string,mixed> */
    public static function toTask(\stdClass $row): array
    {
        $recurring = null;
        if (preg_match('/^every\s+\d+\s+(day|week|month|year)s?$/iD', $row->recurrence_rule ?? '', $matches)) {
            $recurring = ['day' => 'daily', 'week' => 'weekly', 'month' => 'monthly', 'year' => 'yearly'][strtolower($matches[1])];
        }

        return ['id' => $row->id, 'title' => $row->title, 'description' => $row->description, 'priority' => (int) $row->priority, 'due_date' => $row->due_date === null ? null : substr($row->due_date, 0, 10), 'due_time' => $row->due_time, 'parent_id' => $row->parent_id, 'recurrence_rule' => $row->recurrence_rule, 'recurring' => $recurring, 'completed' => (bool) $row->is_completed, 'completed_at' => $row->completed_at, 'position' => (float) $row->position, 'created_at' => $row->created_at, 'updated_at' => $row->updated_at];
    }

    public function handle(Request $request, ?string $id = null): Response
    {
        $mode = match ($request->method()) {
            'GET','HEAD' => $id === null ? 'list' : 'read',
            'POST' => str_ends_with($request->path(), '/reorder') ? 'reorder' : 'create',
            'PUT' => 'update','DELETE' => 'delete',
            default => throw new \LogicException('Invalid task route')
        };
        try {
            $data = $this->input->parse($mode === 'list' ? $request->query->all() : (in_array($mode, ['read', 'delete'], true) ? [] : $request->json()->all()), $mode);
        } catch (InvalidFields $e) {
            return response()->json(Validation::error($e->getMessage(), $e->errors), 400);
        }
        $response = $this->session->handle($request, fn (Request $req) => $this->execute($req->attributes->get('userId'), $id, $mode, $data));

        return $response->getStatusCode() === 401 ? response()->json(['error' => 'Unauthorized.'], 401) : $response;
    }

    /** @param array<string,mixed> $data */
    private function execute(string $owner, ?string $id, string $mode, array $data): Response
    {
        $query = $this->owned($owner);
        if ($mode === 'list') {
            if (isset($data['parent_id'])) {
                $query->where('parent_id', $data['parent_id']);
            }
            if (isset($data['completed'])) {
                $query->where('is_completed', $data['completed']);
            }
            if (isset($data['due_date'])) {
                $query->where('due_date', $data['due_date']);
            }
            if (isset($data['filter'])) {
                $query->where('is_completed', false);
                if ($data['filter'] === 'today') {
                    $query->where('due_date', gmdate('Y-m-d'));
                } else {
                    $query->whereNotNull('due_date');
                }
            }
            if (isset($data['limit']) || isset($data['offset'])) {
                $query->limit($data['limit'] ?? PHP_INT_MAX)->offset($data['offset'] ?? 0);
            }

            return response()->json($query->orderByDesc('priority')->orderBy('position')->get()->map(self::toTask(...))->all());
        }
        if ($mode === 'reorder') {
            $updated = DB::transaction(function () use ($data, $owner) {
                $count = 0;
                foreach ($data['tasks'] as $item) {
                    $row = $this->owned($owner)->where('id', $item['id']);
                    if ($row->lockForUpdate()->first(['id'])) {
                        $row->update(['position' => $item['position']]);
                        $count++;
                    }
                }

                return $count;
            });

            return response()->json(compact('updated'));
        }
        if ($mode === 'create') {
            $id = (string) Str::uuid();
            $query->insert($data + ['id' => $id, 'owner_id' => $owner]);

            return response()->json(self::toTask($this->owned($owner)->where('id', $id)->firstOrFail()), 201);
        }
        if (! Str::isUuid($id)) {
            return response()->json(['error' => 'Task not found'], 404);
        }

        return DB::transaction(function () use ($query, $mode, $id, $data) {
            $query->where('id', $id);
            $row = $query->lockForUpdate()->first();
            if (! $row) {
                return response()->json(['error' => 'Task not found'], 404);
            }
            if ($mode === 'delete') {
                $query->delete();

                return response()->noContent();
            }
            if ($mode === 'update' && $data) {
                if (isset($data['is_completed']) && $data['is_completed'] !== (bool) $row->is_completed) {
                    $data['completed_at'] = $data['is_completed'] ? now('UTC')->format('Y-m-d\\TH:i:s.v\\Z') : null;
                }
                (clone $query)->update($data);
                $row = $query->firstOrFail();
            }

            return response()->json(self::toTask($row));
        });
    }
}
