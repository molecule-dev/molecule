<?php

declare(strict_types=1);

use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

if (! Schema::hasTable('users')) {
    Schema::create('users', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->string('username')->nullable()->unique();
        $table->string('email', 1023)->nullable()->unique();
        $table->string('name')->nullable();
        $table->string('passwordHash');
        $table->string('createdAt');
        $table->string('updatedAt');
    });
}
if (! Schema::hasTable('devices')) {
    Schema::create('devices', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->foreignUuid('userId')->constrained('users')->cascadeOnDelete();
        $table->bigInteger('expiresAt');
    });
}
if (! Schema::hasTable('comments')) {
    Schema::create('comments', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->foreignUuid('userId')->constrained('users')->cascadeOnDelete();
        $table->string('parentId')->index();
        $table->text('body');
        $table->string('createdAt');
        $table->string('updatedAt');
    });
}
