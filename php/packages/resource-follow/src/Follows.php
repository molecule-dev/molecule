<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Symfony\Component\HttpFoundation\Response;

final class Follows
{
    use ResourceActions;

    public function handle(Request $request, ?string $targetType = null, ?string $targetId = null): Response
    {
        $followerId = $request->attributes->get('userId');
        $action = match ($request->method()) {
            'POST' => 'create','DELETE' => 'delete',default => $targetId === null ? 'following' : (! $request->is('*/follow/check/*') ? 'list' : 'check')
        };
        try {
            $query = DB::table('follows');
            if ($action === 'following') {
                return $this->page($request, $query->where('followerId', $followerId));
            }
            if ($action === 'list') {
                return $this->page($request, $query->where(compact('targetType', 'targetId')));
            }
            $identity = compact('followerId', 'targetType', 'targetId');
            if ($action === 'create') {
                return $this->add($query, $identity);
            }
            $query->where($identity);
            if ($action === 'check') {
                return response()->json(['following' => $query->exists()]);
            }
            $query->delete();

            return response()->noContent();
        } catch (\Throwable) {
            return $this->failure('follow', $action, match ($action) {
                'list' => 'list followers','following' => 'list following','check' => 'check follow status','delete' => 'unfollow',default => 'follow'
            });
        }
    }
}
