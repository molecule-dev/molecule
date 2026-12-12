<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Http\Request;
use Molecule\Core\NotificationCenter;
use Symfony\Component\HttpFoundation\Response;

final readonly class Notifications
{
    public function __construct(private NotificationCenter $center, private Session $session) {}

    public function handle(Request $request, ?string $id = null): Response
    {
        if (! $this->session->resolve($request)) {
            return response()->json(['error' => 'Unauthorized'], 401);
        }
        $user = $request->attributes->get('userId');
        if ($id !== null) {
            $ok = $request->isMethod('DELETE') ? $this->center->deleteNotification($user, $id) : $this->center->markRead($user, $id);

            return $ok ? response()->noContent() : response()->json(['error' => 'Not Found'], 404);
        }
        if ($request->is('*/preferences')) {
            if ($request->isMethod('GET')) {
                return response()->json($this->center->getPreferences($user));
            }
            $this->center->setPreferences($user, $request->json()->all());

            return response()->noContent();
        }
        if ($request->is('*/unread-count')) {
            return response()->json(['count' => $this->center->getUnreadCount($user)]);
        }
        if ($request->is('*/read-all')) {
            $this->center->markAllRead($user);

            return response()->noContent();
        }
        $options = [];
        foreach (['limit', 'offset'] as $key) {
            $value = $request->query($key);
            if (is_numeric($value) && is_finite((float) $value)) {
                $options[$key] = $key === 'limit' ? min(500, max(1, (int) $value)) : max(0, (int) $value);
            }
        }
        if ($request->query->has('read')) {
            $options['read'] = $request->query('read') === 'true';
        }
        if ($request->query->has('type')) {
            $options['type'] = $request->query('type');
        }

        return response()->json($this->center->getAll($user, $options));
    }
}
