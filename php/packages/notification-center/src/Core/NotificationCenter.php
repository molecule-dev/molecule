<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class NotificationCenter extends Service
{
    protected function category(): string
    {
        return 'notification-center';
    }

    protected function missing(): string
    {
        return "Notification center provider not configured. Bond one first using bond('notification-center', provider).";
    }

    public function send(mixed $userId, mixed $notification): mixed
    {
        return $this->forward('send', $userId, $notification);
    }

    public function sendBulk(mixed $notifications): mixed
    {
        return $this->forward('sendBulk', $notifications);
    }

    public function getAll(mixed $userId, mixed $options = null): mixed
    {
        return $this->forward('getAll', $userId, $options);
    }

    public function getUnreadCount(mixed $userId): mixed
    {
        return $this->forward('getUnreadCount', $userId);
    }

    public function markRead(mixed $userId, mixed $notificationId): mixed
    {
        return $this->forward('markRead', $userId, $notificationId);
    }

    public function markAllRead(mixed $userId): mixed
    {
        return $this->forward('markAllRead', $userId);
    }

    public function deleteNotification(mixed $userId, mixed $notificationId): mixed
    {
        return $this->forward('delete', $userId, $notificationId);
    }

    public function getPreferences(mixed $userId): mixed
    {
        return $this->forward('getPreferences', $userId);
    }

    public function setPreferences(mixed $userId, mixed $preferences): mixed
    {
        return $this->forward('setPreferences', $userId, $preferences);
    }
}
