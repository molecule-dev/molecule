<?php

declare(strict_types=1);

use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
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
if (! Schema::hasColumn('users', 'twoFactorSecret')) {
    Schema::table('users', static function (Blueprint $table): void {
        $table->string('twoFactorSecret')->nullable();
        $table->string('pendingTwoFactorSecret')->nullable();
        $table->bigInteger('lastTwoFactorTimeStep')->nullable();
    });
}
if (! Schema::hasColumn('users', 'passwordResetToken')) {
    Schema::table('users', static function (Blueprint $table): void {
        $table->string('passwordResetToken', 64)->nullable()->unique();
        $table->string('passwordResetTokenAt')->nullable();
    });
}
if (! Schema::hasColumn('users', 'avatar')) {
    Schema::table('users', static function (Blueprint $table): void {
        $table->longText('avatar')->nullable();
        $table->text('bio')->nullable();
        $table->json('oauthData')->nullable();
        $table->boolean('emailVerified')->default(false);
    });
}
if (! Schema::hasColumn('users', 'oauthServer')) {
    Schema::table('users', static function (Blueprint $table): void {
        $table->string('oauthServer', 128)->nullable();
        $table->string('oauthId', 512)->nullable();
        $table->unique(['oauthServer', 'oauthId']);
    });
}
if (! Schema::hasColumn('users', 'planKey')) {
    Schema::table('users', static function (Blueprint $table): void {
        $table->string('planKey')->nullable();
        $table->string('planExpiresAt')->nullable();
        $table->boolean('planAutoRenews')->nullable();
    });
}
if (! Schema::hasTable('devices')) {
    Schema::create('devices', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->foreignUuid('userId')->constrained('users')->cascadeOnDelete();
        $table->bigInteger('expiresAt');
    });
}
if (! Schema::hasColumn('devices', 'createdAt')) {
    Schema::table('devices', static function (Blueprint $table): void {
        $table->string('createdAt')->nullable();
        $table->string('updatedAt')->nullable();
        $table->text('name')->nullable();
        $table->string('pushPlatform')->nullable();
        $table->json('pushSubscription')->nullable();
        $table->boolean('hasPushSubscription')->nullable();
        $table->index(['userId', 'updatedAt']);
        $table->index(['userId', 'createdAt']);
    });
}
if (! Schema::hasTable('comments')) {
    Schema::create('comments', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->foreignUuid('userId')->nullable()->constrained('users')->cascadeOnDelete();
        $table->string('resourceId')->index();
        $table->text('body');
        $table->string('createdAt');
        $table->string('updatedAt');
    });
}

if (! Schema::hasColumn('comments', 'resourceType')) {
    if (! Schema::hasColumn('comments', 'resourceId')) {
        Schema::table('comments', static function (Blueprint $table): void {
            $table->renameColumn('parentId', 'resourceId');
            $table->uuid('userId')->nullable()->change();
        });
    }
    Schema::table('comments', static function (Blueprint $table): void {
        $table->string('resourceType')->default('project');
        $table->foreignUuid('parentId')->nullable()->constrained('comments')->cascadeOnDelete();
        $table->string('authorName', 120)->nullable();
        $table->string('editedAt')->nullable();
        $table->index(['resourceType', 'resourceId', 'createdAt']);
    });
}
if (! Schema::hasTable('comment_numbers')) {
    Schema::create('comment_numbers', static function (Blueprint $table): void {
        $table->integer('number')->primary();
        $table->foreignUuid('commentId')->unique()->constrained('comments')->cascadeOnDelete();
    });
    DB::transaction(static function (): void {
        $number = 0;
        foreach (DB::table('comments')->orderBy('createdAt')->orderBy('id')->lazy() as $row) {
            DB::table('comment_numbers')->insert(['number' => ++$number, 'commentId' => $row->id]);
        }
    });
}

if (! Schema::hasTable('audit_log')) {
    Schema::create('audit_log', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->string('actor')->index();
        $table->string('action')->index();
        $table->string('resource')->index();
        $table->string('resource_id')->nullable();
        $table->longText('details')->nullable();
        $table->string('ip')->nullable();
        $table->text('user_agent')->nullable();
        $table->string('timestamp')->index();
    });
}

if (! Schema::hasTable('tasks')) {
    Schema::create('tasks', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->uuid('owner_id')->index();
        $table->uuid('parent_id')->nullable()->index();
        $table->string('title', 1000);
        $table->text('description')->nullable();
        $table->smallInteger('priority')->default(4);
        $table->date('due_date')->nullable()->index();
        $table->string('due_time', 8)->nullable();
        $table->string('recurrence_rule')->nullable();
        $table->double('position')->default(0);
        $table->boolean('is_completed')->default(false)->index();
        $table->string('completed_at')->nullable();
        $table->timestamp('created_at')->useCurrent();
        $table->timestamp('updated_at')->useCurrent();
        $table->index(['owner_id', 'is_completed', 'position']);
    });
}

if (! Schema::hasTable('bookmarks')) {
    Schema::create('bookmarks', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->uuid('userId');
        $table->string('resourceType');
        $table->string('resourceId');
        $table->string('folder')->nullable();
        $table->timestamp('createdAt')->useCurrent();
        $table->unique(['userId', 'resourceType', 'resourceId']);
    });
}
if (! Schema::hasTable('follows')) {
    Schema::create('follows', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->uuid('followerId');
        $table->string('targetType');
        $table->string('targetId');
        $table->timestamp('createdAt')->useCurrent();
        $table->unique(['followerId', 'targetType', 'targetId']);
    });
}
if (! Schema::hasTable('reactions')) {
    Schema::create('reactions', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->string('resourceType');
        $table->string('resourceId');
        $table->uuid('userId');
        $table->string('type', 50);
        $table->timestamp('createdAt')->useCurrent();
        $table->unique(['resourceType', 'resourceId', 'userId', 'type']);
    });
}

if (! Schema::hasTable('notifications')) {
    Schema::create('notifications', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->uuid('user_id');
        $table->string('type');
        $table->text('title');
        $table->text('body');
        $table->boolean('read')->default(false);
        $table->text('data')->nullable();
        $table->text('channels')->nullable();
        $table->string('created_at', 24);
        $table->index(['user_id', 'created_at', 'id']);
        $table->index(['user_id', 'read']);
    });
}
if (! Schema::hasTable('notification_preferences')) {
    Schema::create('notification_preferences', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->uuid('user_id')->unique();
        $table->boolean('email');
        $table->boolean('push');
        $table->boolean('sms');
        $table->text('channels');
    });
}
if (! Schema::hasTable('notifications_preferences')) {
    Schema::create('notifications_preferences', static function (Blueprint $table): void {
        $table->uuid('userId')->primary();
        $table->text('preferences');
    });
}

if (! Schema::hasTable('runtime_flags')) {
    Schema::create('runtime_flags', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->string('name')->unique();
        $table->boolean('enabled');
        $table->text('description')->nullable();
        $table->text('rules')->nullable();
        $table->integer('percentage')->nullable();
        $table->string('created_at', 24);
        $table->string('updated_at', 24);
    });
}
if (! Schema::hasTable('feature_flags')) {
    Schema::create('feature_flags', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->uuid('user_id');
        $table->uuid('project_id')->nullable();
        $table->string('key', 120);
        $table->string('name');
        $table->text('description')->nullable();
        $table->string('flag_type');
        $table->text('default_value');
        $table->boolean('is_enabled');
        $table->integer('rollout_percentage');
        $table->string('state');
        $table->string('environment', 64);
        $table->integer('stale_days');
        $table->timestamp('created_at')->useCurrent();
        $table->timestamp('updated_at')->useCurrent();
        $table->index(['user_id', 'updated_at']);
    });
}
if (! Schema::hasTable('feature_flag_targeting_rules')) {
    Schema::create('feature_flag_targeting_rules', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->foreignUuid('flag_id')->constrained('feature_flags')->cascadeOnDelete();
        $table->string('attribute', 120);
        $table->string('operator', 40);
        $table->text('value')->nullable();
        $table->text('serve_value')->nullable();
        $table->integer('priority');
        $table->text('description')->nullable();
    });
}

if (! Schema::hasTable('projects')) {
    Schema::create('projects', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->foreignUuid('userId')->constrained('users')->cascadeOnDelete();
        $table->text('name');
        $table->string('slug')->unique();
        $table->string('projectType');
        foreach (['framework', 'packages', 'templateSlug', 'brandingSpec', 'envVars', 'sandboxId', 'sandboxStatus', 'lastActiveAt', 'settings'] as $field) {
            $table->text($field)->nullable();
        }
        $table->timestamp('createdAt')->useCurrent();
        $table->timestamp('updatedAt', 3)->useCurrent();
        $table->string('productionRegion')->nullable();
        $table->index(['userId', 'updatedAt']);
    });
}
if (! Schema::hasTable('products')) {
    Schema::create('products', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->string('name');
        $table->string('slug')->unique();
        $table->text('description')->nullable();
        $table->bigInteger('price');
        $table->string('currency', 3);
        $table->string('status', 20);
        $table->text('imageUrl')->nullable();
        $table->string('sku', 100)->nullable();
        $table->integer('inventory')->nullable();
        $table->timestamp('createdAt')->useCurrent();
        $table->timestamp('updatedAt', 3)->useCurrent();
        $table->timestamp('deletedAt', 3)->nullable();
    });
}
if (! Schema::hasTable('product_variants')) {
    Schema::create('product_variants', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->foreignUuid('productId')->constrained('products')->cascadeOnDelete();
        $table->string('name');
        $table->string('sku', 100)->nullable();
        $table->bigInteger('price')->nullable();
        $table->integer('inventory')->nullable();
        $table->timestamp('createdAt')->useCurrent();
        $table->timestamp('updatedAt', 3)->useCurrent();
    });
}
if (! Schema::hasTable('properties')) {
    Schema::create('properties', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->uuid('ownerId')->nullable()->index();
        $table->string('name');
        $table->string('slug')->unique();
        $table->text('description')->nullable();
        $table->string('type')->default('apartment');
        $table->string('status')->default('draft');
        $table->string('addressLine1');
        $table->string('addressLine2')->nullable();
        $table->string('city');
        $table->string('region')->nullable();
        $table->string('postalCode')->nullable();
        $table->string('countryCode', 2);
        $table->double('latitude')->nullable();
        $table->double('longitude')->nullable();
        $table->integer('unitCount')->default(0);
        $table->text('coverImageUrl')->nullable();
        $table->timestamp('createdAt')->useCurrent();
        $table->timestamp('updatedAt', 3)->useCurrent();
        $table->timestamp('deletedAt', 3)->nullable();
    });
}
foreach (['units', 'amenities', 'photos'] as $part) {
    if (! Schema::hasTable('property_'.$part)) {
        Schema::create('property_'.$part, static function (Blueprint $table) use ($part): void {
            $table->uuid('id')->primary();
            $table->foreignUuid('propertyId')->constrained('properties')->cascadeOnDelete();
            if ($part === 'units') {
                $table->string('name');
                $table->text('description')->nullable();
                foreach (['floor', 'bedrooms', 'bathrooms', 'maxOccupancy'] as $field) {
                    $table->integer($field)->nullable();
                }
                $table->double('areaSquareMetres')->nullable();
                $table->boolean('isAvailable')->default(true);
            } elseif ($part === 'amenities') {
                $table->string('code', 64);
                $table->string('label', 160);
                $table->unique(['propertyId', 'code']);
            } else {
                $table->text('url');
                $table->text('caption')->nullable();
                $table->integer('position')->default(0);
            }
            $table->timestamp('createdAt')->useCurrent();
            if ($part === 'units') {
                $table->timestamp('updatedAt', 3)->useCurrent();
            }
        });
    }
}
if (! Schema::hasTable('addresses')) {
    Schema::create('addresses', static function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->foreignUuid('userId')->constrained('users')->cascadeOnDelete();
        $table->string('label', 100)->nullable();
        $table->string('recipientName');
        $table->string('line1');
        $table->string('line2')->nullable();
        $table->string('city');
        $table->string('region')->nullable();
        $table->string('postalCode', 32);
        $table->char('countryIso', 2);
        $table->string('phone', 64)->nullable();
        $table->boolean('isDefaultShipping')->default(false);
        $table->boolean('isDefaultBilling')->default(false);
        $table->timestamp('createdAt')->useCurrent();
        $table->timestamp('updatedAt')->useCurrent();
    });
}
