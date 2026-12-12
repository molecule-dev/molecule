<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Symfony\Component\HttpFoundation\Response;

final class Comments
{
    private function body(Request $request): string
    {
        $body = $request->input('body');
        abort_unless(is_string($body) && trim($body) !== '' && mb_strlen($body) <= 10000, 400);

        return $body;
    }

    public function create(Request $request, string $parent): JsonResponse
    {
        $now = now()->toISOString();
        $row = ['id' => (string) Str::uuid(), 'userId' => $request->attributes->get('userId'), 'parentId' => $parent, 'body' => $this->body($request), 'createdAt' => $now, 'updatedAt' => $now];
        DB::table('comments')->insert($row);

        return response()->json($row, 201);
    }

    public function count(string $parent): JsonResponse
    {
        return response()->json(['count' => DB::table('comments')->where('parentId', $parent)->count()]);
    }

    public function read(string $id): JsonResponse
    {
        abort_unless(Str::isUuid($id), 404);

        return response()->json(DB::table('comments')->where('id', $id)->firstOrFail());
    }

    public function update(Request $request, string $id): JsonResponse
    {
        abort_unless(Str::isUuid($id), 404);
        $updated = DB::table('comments')->where(['id' => $id, 'userId' => $request->attributes->get('userId')])->update(['body' => $this->body($request), 'updatedAt' => now()->toISOString()]);
        abort_unless($updated === 1, 404);

        return $this->read($id);
    }

    public function delete(Request $request, string $id): Response
    {
        abort_unless(Str::isUuid($id), 404);
        $deleted = DB::table('comments')->where(['id' => $id, 'userId' => $request->attributes->get('userId')])->delete();
        abort_unless($deleted === 1, 404);

        return response()->noContent();
    }
}
