<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Molecule\Middleware\InvalidFields;
use Molecule\Middleware\ObjectSchema;
use Symfony\Component\HttpFoundation\Response;

final readonly class FlagResource
{
    private const STATES = ['enum', ['on', 'off', 'killed', 'scheduled']];

    private const ENVIRONMENT = ['string', 1, 64];

    private const PROJECT = ['string', 'uuid' => true];

    private const FIELDS = ['default_value' => ['any'], 'rollout_percentage' => ['number', 0, 100], 'is_enabled' => ['boolean']];

    private const CREATE = ['project_id' => self::PROJECT, 'key' => ['string', 1, 120, 'required' => true, 'pattern' => '/^[a-zA-Z0-9_.-]+$/'], 'name' => ['string', 1, 255, 'required' => true], 'description' => ['string', 0, 2000], 'flag_type' => ['enum', ['boolean', 'multivariate', 'string', 'number']], ...self::FIELDS, 'environment' => self::ENVIRONMENT, 'stale_days' => ['number', 0, 32767]];

    private const UPDATE = ['name' => ['string', 1, 255], 'description' => ['string', 0, 2000], ...self::FIELDS, 'state' => self::STATES, 'environment' => self::ENVIRONMENT, 'stale_days' => ['number', 0, 32767]];

    private const RULE = ['attribute' => ['string', 1, 120, 'required' => true], 'operator' => ['string', 1, 40, 'required' => true], 'value' => ['any'], 'serve_value' => ['any'], 'priority' => ['number', 0, 10000], 'description' => ['string', 0, 2000]];

    private const QUERY = ['page' => ['number', 1], 'limit' => ['number', 1, 200], 'project_id' => self::PROJECT, 'environment' => self::ENVIRONMENT, 'state' => self::STATES];

    public function __construct(private Session $session) {}

    /** @return array<string,mixed> */
    private function input(Request $request, bool $rules): array
    {
        if ($request->isMethod('GET')) {
            return ObjectSchema::parse(self::QUERY, $request->query->all(), true);
        }
        if ($request->isMethod('DELETE')) {
            return [];
        }
        $schema = $rules ? self::RULE : ($request->isMethod('POST') ? self::CREATE : self::UPDATE);
        $data = ObjectSchema::parse($schema, $request->json()->all());
        foreach (['default_value', 'value', 'serve_value'] as $key) {
            if (array_key_exists($key, $data)) {
                if ($key === 'default_value' && $data[$key] === null) {
                    $data[$key] = false;
                }
                if ($data[$key] !== null) {
                    $data[$key] = json_encode($data[$key], JSON_THROW_ON_ERROR);
                }
            }
        }

        return $data;
    }

    /** @return array<string,mixed> */
    private function present(object $row): array
    {
        $result = (array) $row;
        foreach (['default_value', 'value', 'serve_value'] as $key) {
            if (isset($result[$key])) {
                $value = json_decode($result[$key], true, flags: JSON_THROW_ON_ERROR);
                $result[$key] = DB::connection()->getDriverName() === 'sqlite' && is_bool($value) ? (int) $value : $value;
            }
        }

        return $result;
    }

    public function handle(Request $request, ?string $id = null, ?string $ruleId = null): Response
    {
        $rules = $request->is('*/rules') || $ruleId !== null;
        try {
            $data = $request->isMethod('GET') && $id !== null ? [] : $this->input($request, $rules);
        } catch (InvalidFields $e) {
            return response()->json(['error' => 'Validation failed', 'errors' => $e->errors], 400);
        }
        if (! $this->session->resolve($request)) {
            return response()->json(['error' => 'Unauthorized.'], 401);
        }
        $user = $request->attributes->get('userId');
        $query = DB::table('feature_flags')->where('user_id', $user);
        if ($id === null) {
            if ($request->isMethod('POST')) {
                $id = (string) Str::uuid();
                DB::table('feature_flags')->insert($data + ['id' => $id, 'user_id' => $user, 'flag_type' => 'boolean', 'default_value' => 'false', 'rollout_percentage' => 0, 'is_enabled' => false, 'state' => 'off', 'environment' => 'production', 'stale_days' => 30]);

                return response()->json($this->present($query->where('id', $id)->firstOrFail()), 201);
            }
            $page = $data['page'] ?? 1;
            $limit = $data['limit'] ?? 50;
            foreach (['state', 'project_id', 'environment'] as $field) {
                if (isset($data[$field])) {
                    $query->where($field, $data[$field]);
                }
            }
            $total = $query->count();
            $data = $query->orderByDesc('updated_at')->orderByDesc('created_at')->forPage($page, $limit)->get()->map($this->present(...))->all();

            return response()->json(compact('data', 'total', 'page', 'limit'));
        }
        if (DB::connection()->getDriverName() === 'pgsql' && ! Str::isUuid($id)) {
            return $this->missing($ruleId !== null);
        }
        $query->where('id', $id);
        if (! $query->exists()) {
            return $this->missing($ruleId !== null);
        }
        if ($rules) {
            $target = DB::table('feature_flag_targeting_rules')->where('flag_id', $id);
            if ($ruleId !== null) {
                if (DB::connection()->getDriverName() === 'pgsql' && ! Str::isUuid($ruleId)) {
                    return $this->missing(true);
                }

                return $target->where('id', $ruleId)->delete() ? response()->noContent() : $this->missing(true);
            }
            if ($request->isMethod('GET')) {
                return response()->json($target->orderBy('priority')->get()->map($this->present(...))->all());
            }
            $ruleId = (string) Str::uuid();
            DB::table('feature_flag_targeting_rules')->insert($data + ['id' => $ruleId, 'flag_id' => $id, 'priority' => 100]);

            return response()->json($this->present($target->where('id', $ruleId)->firstOrFail()), 201);
        }
        if ($request->isMethod('DELETE')) {
            $query->delete();

            return response()->noContent();
        }
        if ($request->isMethod('PUT') && $data) {
            $query->update($data);
        }

        return response()->json($this->present($query->firstOrFail()));
    }

    private function missing(bool $rule): Response
    {
        return response()->json(['error' => $rule ? 'Rule not found' : 'Flag not found'], 404);
    }
}
