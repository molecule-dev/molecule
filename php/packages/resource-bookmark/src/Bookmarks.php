<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Symfony\Component\HttpFoundation\Response;

final class Bookmarks
{
    use ResourceActions;

    public function handle(Request $request, ?string $resourceType = null, ?string $resourceId = null): Response
    {
        $userId = $request->attributes->get('userId');
        $action = match ($request->method()) {
            'POST' => 'create','DELETE' => 'delete',default => $resourceId !== null ? 'check' : ($request->is('*/folders') ? 'folders' : 'list')
        };
        try {
            $query = DB::table('bookmarks')->where('userId', $userId);
            if ($action === 'create') {
                $input = $request->json()->all();
                if ($error = $this->invalidFields('bookmark', $input, ['resourceType' => 255, 'resourceId' => 255, 'folder' => 255])) {
                    return $error;
                }

                return $this->add($query, ['userId' => $userId, 'resourceType' => $input['resourceType'], 'resourceId' => $input['resourceId']], ['folder' => $input['folder'] ?? null]);
            }
            if ($action === 'folders') {
                $folders = $query->whereNotNull('folder')->where('folder', '!=', '')->distinct()->pluck('folder')->all();
                sort($folders, SORT_STRING);

                return response()->json(compact('folders'));
            }
            if ($action === 'list') {
                foreach (['resourceType', 'folder'] as $k) {
                    $filter = $request->query($k);
                    if (is_string($filter) && $filter !== '') {
                        $query->where($k, $filter);
                    }
                }

                return $this->page($request, $query);
            }
            $query->where(compact('resourceType', 'resourceId'));
            if ($action === 'check') {
                return response()->json(['bookmarked' => $query->exists()]);
            }
            $query->delete();

            return response()->noContent();
        } catch (\Throwable) {
            return $this->failure('bookmark', $action, match ($action) {
                'check' => 'check bookmark','folders' => 'list folders','list' => 'list bookmarks','delete' => 'remove bookmark',default => 'add bookmark'
            });
        }
    }
}
