<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Symfony\Component\HttpFoundation\Response;

final class TopicPreferences
{
    private const DEFAULTS = ['email' => true, 'push' => true, 'sms' => true, 'inApp' => true];

    private const TABLE = 'notifications_preferences';

    /** @return array<string,array<string,bool>> */
    public function getPreferences(string $userId): array
    {
        $value = DB::table(self::TABLE)->where('userId', $userId)->value('preferences');

        return json_decode($value ?? '{}', true, flags: JSON_THROW_ON_ERROR);
    }

    /** @param array<string,array<string,bool>> $patch
     * @return array<string,array<string,bool>> */
    public function updatePreferences(string $userId, array $patch): array
    {
        return DB::transaction(function () use ($userId, $patch): array {
            $table = DB::table(self::TABLE);
            $table->upsert([['userId' => $userId, 'preferences' => '{}']], ['userId'], ['userId']);
            $current = $this->getPreferences($userId);
            foreach ($patch as $topic => $values) {
                $current[$topic] = array_replace($current[$topic] ?? self::DEFAULTS, $values);
            }
            $table->where('userId', $userId)->update(['preferences' => json_encode((object) $current, JSON_THROW_ON_ERROR)]);

            return $current;
        });
    }

    public function isEnabled(string $userId, string $type, string $channel): bool
    {
        return $this->getPreferences($userId)[$type][$channel] ?? true;
    }

    private function valid(mixed $input): bool
    {
        if (! $input instanceof \stdClass) {
            return false;
        }
        foreach (get_object_vars($input) as $topic => $entry) {
            if ($topic === '' || ! $entry instanceof \stdClass) {
                return false;
            }
            foreach (get_object_vars($entry) as $key => $value) {
                if (! isset(self::DEFAULTS[$key]) || ! is_bool($value)) {
                    return false;
                }
            }
        }

        return true;
    }

    public function handle(Request $request): Response
    {
        $user = $request->attributes->get('userId');
        $put = $request->isMethod('PUT');
        if ($put && ! $this->valid(json_decode($request->getContent()))) {
            return response()->json(['error' => 'Invalid notification preferences payload', 'errorKey' => 'notificationsPreferences.error.validationFailed'], 400);
        }
        try {
            $preferences = $put ? $this->updatePreferences($user, $request->json()->all()) : $this->getPreferences($user);

            return response()->json(['preferences' => (object) $preferences]);
        } catch (\Throwable $e) {
            report($e);
            $action = $put ? 'update' : 'load';

            return response()->json(['error' => "Failed to $action notification preferences", 'errorKey' => "notificationsPreferences.error.{$action}Failed"], 500);
        }
    }
}
