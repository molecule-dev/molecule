<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Database\QueryException;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Molecule\Utilities\Slug;
use Symfony\Component\HttpFoundation\Response;

final readonly class Projects
{
    private const array TYPES = ['api', 'app', 'full-stack', 'static', 'status-page', 'status-page-edge'];

    private const int JSON = JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_LINE_TERMINATORS;

    public function __construct(private Session $session) {}

    private function error(int $code, string $errorKey, string $error): Response
    {
        return response()->json(compact('error', 'errorKey'), $code);
    }

    public function handle(Request $request, ?string $id = null): Response
    {
        $response = $this->session->handle($request, fn (Request $r) => $this->execute($r, $r->attributes->get('userId'), $id));

        return $response->getStatusCode() === 401 ? $this->error(401, 'user.error.unauthorized', 'Unauthorized') : $response;
    }

    private function execute(Request $request, string $owner, ?string $id): Response
    {
        $owned = DB::table('projects')->where('userId', $owner);
        $input = $request->json()->all();
        $mode = match ($request->method()) {
            'POST' => 'create','PATCH' => 'update','DELETE' => 'delete',default => $id === null ? 'list' : 'read'
        };
        $noun = $mode === 'list' ? 'projects' : 'project';
        try {
            if ($mode === 'list') {
                return response()->json($owned->orderByDesc('updatedAt')->get());
            }
            if ($mode === 'create') {
                if (! is_string($input['name'] ?? null) || $input['name'] === '' || ! isset($input['projectType']) || $input['projectType'] === '') {
                    return $this->error(400, 'project.error.nameAndTypeRequired', 'name and projectType are required');
                }
                if (! in_array($input['projectType'], self::TYPES, true)) {
                    return $this->error(400, 'project.error.invalidType', 'Unsupported projectType; expected one of: '.implode(', ', self::TYPES));
                }
                $id = (string) Str::uuid();
                $slug = (new Slug(DB::connection()))->uniqueSlugInTable('projects', 'slug', $input['name'], ['maxLength' => 255, 'fallback' => 'project']);
                DB::table('projects')->insert(['id' => $id, 'userId' => $owner, 'slug' => $slug, 'name' => $input['name'], 'projectType' => $input['projectType'], 'framework' => $input['framework'] ?? null, 'packages' => json_encode($input['packages'] ?? [], self::JSON), 'settings' => '{}', 'envVars' => '{}', 'sandboxStatus' => 'stopped', 'productionRegion' => $input['productionRegion'] ?? null]);

                return response()->json($owned->where('id', $id)->first(), 201);
            }

            return DB::transaction(function () use ($id, $owned, $input, $mode) {
                $query = $owned->where('id', $id);
                $row = (clone $query)->lockForUpdate()->first();
                if (! $row) {
                    return $this->error(403, 'project.error.forbidden', 'Access denied');
                }
                if ($mode === 'read') {
                    return response()->json($row);
                }
                if ($mode === 'delete') {
                    $query->delete();

                    return response()->noContent();
                }
                $data = ['updatedAt' => now('UTC')->format('Y-m-d\\TH:i:s.v\\Z')] + array_intersect_key($input, array_flip(['name', 'sandboxId', 'sandboxStatus', 'framework', 'projectType', 'templateSlug']));
                foreach (['packages', 'brandingSpec'] as $key) {
                    if (array_key_exists($key, $input)) {
                        $data[$key] = json_encode($input[$key], self::JSON);
                    }
                }
                foreach (['envVars', 'settings'] as $key) {
                    if (array_key_exists($key, $input)) {
                        $base = json_decode($row->$key);
                        $data[$key] = json_encode((object) array_replace(is_object($base) ? (array) $base : [], (array) $input[$key]), self::JSON);
                    }
                }
                $query->update($data);

                return response()->json($query->first());
            });
        } catch (QueryException) {
            return $this->error(500, "project.error.{$mode}Failed", "Failed to $mode $noun");
        }
    }
}
