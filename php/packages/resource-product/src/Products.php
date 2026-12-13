<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Database\QueryException;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Molecule\Core\Permissions;
use Molecule\Utilities\Slug;
use Symfony\Component\HttpFoundation\Response;

final readonly class Products
{
    public function __construct(private Session $session, private Permissions $permissions) {}

    private function error(int $status, string $errorKey, string $error): Response
    {
        return response()->json(compact('error', 'errorKey'), $status);
    }

    private function admin(\stdClass $claims): bool
    {
        $grants = is_array($claims->permissions ?? null) ? $claims->permissions : [];
        if (($claims->isAdmin ?? false) === true || ($claims->role ?? null) === 'admin' || (is_array($claims->roles ?? null) && in_array('admin', $claims->roles, true)) || in_array('admin', $grants, true) || in_array('product:manage', $grants, true)) {
            return true;
        }
        try {
            return $this->permissions->hasProvider() && $this->permissions->can('user:'.$claims->userId, 'manage', 'product') === true;
        } catch (\Throwable) {
            return false;
        }
    }

    public function handle(Request $request, ?string $id = null): Response
    {
        $variants = str_ends_with($request->path(), '/variants');
        if (in_array($request->method(), ['GET', 'HEAD'], true)) {
            return $this->execute($request, $id, $variants);
        }

        return $this->session->handle($request, fn (Request $r) => $this->admin($r->attributes->get('verifiedClaims')) ? $this->execute($r, $id, $variants) : $this->error(403, 'product.error.forbidden', 'Admin access required to manage products'));
    }

    private static function integer(mixed $value, int $max): bool
    {
        return (is_int($value) || is_float($value) && floor($value) === $value) && $value >= 0 && $value <= $max;
    }

    private function execute(Request $request, ?string $id, bool $variants): Response
    {
        $mode = match ($request->method()) {
            'POST' => $variants ? 'createVariant' : 'create','PATCH' => 'update','DELETE' => 'delete',default => $variants ? 'listVariants' : ($id === null ? 'list' : 'read')
        };
        $description = match ($mode) {
            'list' => 'list products','listVariants' => 'list product variants','createVariant' => 'create product variant',default => "$mode product"
        };
        $input = $request->json()->all();
        $query = DB::table('products')->whereNull('deletedAt');
        try {
            if ($mode === 'list') {
                $page = max(1, (int) $request->query('page', '1'));
                $perPage = min(100, max(1, (int) $request->query('perPage', '20') ?: 20));
                $status = $request->query('status');
                if (is_string($status) && $status !== '') {
                    $query->where('status', $status);
                }
                $data = $query->orderByDesc('createdAt')->forPage($page, $perPage)->get();

                return response()->json(compact('data', 'page', 'perPage'));
            }
            if ($mode === 'create' || $mode === 'update') {
                if (($mode === 'create' || array_key_exists('name', $input)) && (! is_string($input['name'] ?? null) || trim($input['name']) === '')) {
                    return $this->error(400, 'product.error.nameRequired', 'Product name is required');
                }
                if (($mode === 'create' || array_key_exists('price', $input)) && ! self::integer($input['price'] ?? null, 9007199254740991)) {
                    return $this->error(400, 'product.error.invalidPrice', 'A valid price is required');
                }
                if (isset($input['inventory']) && ! self::integer($input['inventory'], 2147483647)) {
                    return $this->error(400, 'resource.error.badRequest', 'Bad request.');
                }
            }
            if ($mode === 'create') {
                if (Slug::slugify($input['name'], ['maxLength' => 255]) === '') {
                    return $this->error(400, 'product.error.invalidName', 'Product name is invalid');
                }
                $slug = (new Slug(DB::connection()))->uniqueSlugInTable('products', 'slug', $input['name'], ['maxLength' => 255]);
                $id = (string) Str::uuid();
                DB::table('products')->insert(['id' => $id, 'name' => trim($input['name']), 'slug' => $slug, 'price' => $input['price'], 'currency' => $input['currency'] ?? 'USD', 'status' => $input['status'] ?? 'draft', 'imageUrl' => $input['imageUrl'] ?? null, 'description' => $input['description'] ?? null, 'sku' => $input['sku'] ?? null, 'inventory' => $input['inventory'] ?? null]);

                return response()->json($query->where('id', $id)->first(), 201);
            }
            $query->where('id', $id);
            $row = (clone $query)->first();
            if (! $row) {
                return $this->error(404, 'product.error.notFound', 'Product not found');
            }
            if ($mode === 'read') {
                return response()->json($row);
            }
            if ($mode === 'listVariants') {
                return response()->json(DB::table('product_variants')->where('productId', $id)->orderBy('createdAt')->get());
            }
            if ($mode === 'createVariant') {
                if (! is_string($input['name'] ?? null) || trim($input['name']) === '') {
                    return $this->error(400, 'product.error.variantNameRequired', 'Variant name is required');
                }
                $variant = (string) Str::uuid();
                $table = DB::table('product_variants');
                $table->insert(['id' => $variant, 'name' => trim($input['name']), 'productId' => $id, 'sku' => $input['sku'] ?? null, 'price' => $input['price'] ?? null, 'inventory' => $input['inventory'] ?? null]);

                return response()->json($table->where('id', $variant)->first(), 201);
            }
            $now = now('UTC')->format('Y-m-d\TH:i:s.v\Z');
            if ($mode === 'delete') {
                $query->update(['deletedAt' => $now, 'updatedAt' => $now]);

                return response()->noContent();
            }
            $query->update(['updatedAt' => $now] + array_intersect_key($input, array_flip(['name', 'description', 'price', 'currency', 'status', 'imageUrl', 'sku', 'inventory'])));

            return response()->json($query->first());
        } catch (QueryException) {

            return $this->error(500, "product.error.{$mode}Failed", "Failed to $description");
        }
    }
}
