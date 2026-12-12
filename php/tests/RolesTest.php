<?php

declare(strict_types=1);

namespace Molecule\Tests;

use InvalidArgumentException;
use Molecule\Bonds;
use Molecule\Core\Permissions;
use Molecule\Providers\CasbinPermissions;
use Molecule\Providers\CustomPermissions;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class RolesTest extends TestCase
{
    public function test_custom(): void
    {
        $this->compare('custom');
    }

    public function test_casbin(): void
    {
        $this->compare('casbin');
    }

    private function compare(string $name): void
    {
        $node = new Process(['node', __DIR__.'/published/roles.mjs']);
        $variants = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$name];
        self::assertCount(2, $variants);
        foreach ($variants as $variant) {
            $core = new Permissions(new Bonds);
            $core->setProvider($name === 'custom' ? new CustomPermissions($variant['wildcards']) : new CasbinPermissions);
            self::assertCount(42, $variant['cases']);
            foreach ($variant['cases'] as $case) {
                $method = $case['method'];
                try {
                    $result = $core->$method(...$case['args']);
                    self::assertArrayHasKey('result', $case, $method);
                    self::assertSame($case['result'], $result, $method);
                } catch (InvalidArgumentException $error) {
                    self::assertSame($case['error'], $error->getMessage(), $method);
                }
            }
            $role = $core->createRole(['name' => 'auto', 'permissions' => [['action' => 'write', 'resource' => 'note']]]);
            self::assertMatchesRegularExpression('/^perm-\d{13}-[a-z0-9]{6}$/', $role['permissions'][0]['id']);
            $core->assign('subject', 'auto');
            $role['permissions'][0]['action'] = 'other';
            self::assertTrue($core->can('subject', 'write', 'note'));
            self::assertFalse($core->can('subject', 'other', 'note'));
        }
    }
}
