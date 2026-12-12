<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Database\Query\Builder;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;

final readonly class DatabaseNotificationCenter
{
    public function __construct(private string $tableName = 'notifications', private string $preferencesTableName = 'notification_preferences') {}

    private function owned(string $userId): Builder
    {
        return DB::table($this->tableName)->where('user_id', $userId);
    }

    private function decode(?string $value): ?object
    {
        $decoded = json_decode($value ?? 'null');

        return is_object($decoded) ? $decoded : null;
    }

    /** @return array<string,mixed> */
    private function present(\stdClass $row): array
    {
        $item = ['id' => $row->id, 'userId' => $row->user_id, 'type' => $row->type, 'title' => $row->title, 'body' => $row->body, 'read' => (bool) $row->read];
        if ($data = $this->decode($row->data)) {
            $item['data'] = $data;
        }
        $item['createdAt'] = $row->created_at;

        return $item;
    }

    /** @param array<string,mixed> $notification
     * @return array<string,mixed> */
    public function send(string $userId, array $notification): array
    {
        $row = ['id' => (string) Str::uuid(), 'user_id' => $userId, 'type' => $notification['type'], 'title' => $notification['title'], 'body' => $notification['body'], 'read' => false, 'created_at' => (new \DateTimeImmutable('now', new \DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z')];
        foreach (['data', 'channels'] as $key) {
            $row[$key] = isset($notification[$key]) ? json_encode($notification[$key], JSON_THROW_ON_ERROR) : null;
        }
        DB::table($this->tableName)->insert($row);

        return $this->present((object) $row);
    }

    /** @param list<array{userId:string,notification:array<string,mixed>}> $notifications
     * @return list<array<string,mixed>> */
    public function sendBulk(array $notifications): array
    {
        if (! $notifications) {
            return [];
        }

        return DB::transaction(function () use ($notifications): array {
            $items = [];
            foreach ($notifications as $entry) {
                $items[] = $this->send($entry['userId'], $entry['notification']);
            }

            return $items;
        });
    }

    /** @param array<string,mixed>|null $options
     * @return array<string,mixed> */
    public function getAll(string $userId, ?array $options = null): array
    {
        $query = $this->owned($userId);
        if (isset($options['read'])) {
            $query->where('read', $options['read']);
        }
        if (isset($options['type']) && $options['type'] !== '') {
            $query->where('type', $options['type']);
        }
        $limit = $options['limit'] ?? 50;
        $offset = $options['offset'] ?? 0;
        $total = $query->count();
        $items = [];
        foreach ($query->orderByDesc('created_at')->orderByDesc('id')->limit($limit)->offset($offset)->get() as $row) {
            $items[] = $this->present($row);
        }

        return compact('items', 'total', 'offset', 'limit');
    }

    public function getUnreadCount(string $userId): int
    {
        return $this->owned($userId)->where('read', false)->count();
    }

    public function markRead(string $userId, string $notificationId): bool
    {
        return $this->owned($userId)->where('id', $notificationId)->update(['read' => true]) > 0;
    }

    public function markAllRead(string $userId): void
    {
        $this->owned($userId)->where('read', false)->update(['read' => true]);
    }

    public function delete(string $userId, string $notificationId): bool
    {
        return $this->owned($userId)->where('id', $notificationId)->delete() > 0;
    }

    /** @return array<string,mixed> */
    public function getPreferences(string $userId): array
    {
        $row = DB::table($this->preferencesTableName)->where('user_id', $userId)->first();

        return ['email' => (bool) ($row->email ?? true), 'push' => (bool) ($row->push ?? true), 'sms' => (bool) ($row->sms ?? false), 'channels' => $this->decode($row->channels ?? null) ?? new \stdClass];
    }

    /** @param array<string,mixed> $preferences */
    public function setPreferences(string $userId, array $preferences): void
    {
        $fields = array_intersect_key($preferences, array_flip(['email', 'push', 'sms', 'channels']));
        if (array_key_exists('channels', $fields)) {
            $fields['channels'] = json_encode((object) $fields['channels'], JSON_THROW_ON_ERROR);
        }
        $record = $fields + ['id' => (string) Str::uuid(), 'user_id' => $userId, 'email' => true, 'push' => true, 'sms' => false, 'channels' => '{}'];
        DB::table($this->preferencesTableName)->upsert([$record], ['user_id'], array_keys($fields) ?: ['user_id']);
    }
}
