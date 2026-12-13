<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\DataStore;
use RuntimeException;
use Throwable;

final class DatabaseWorkflow
{
    public readonly string $name;

    /** @var array<string,callable(array<string,mixed>&):bool> */
    private array $guards = [];

    /** @var array<string,callable(array<string,mixed>&):void> */
    private array $actions = [];

    /** @var array<string,callable(array<string,mixed>&):void> */
    private array $hooks = [];

    public function __construct(private readonly DataStore|Bonds $store)
    {
        $this->name = 'database';
    }

    /** @param callable(array<string,mixed>&):bool $fn */
    public function registerGuard(string $key, callable $fn): void
    {
        $this->guards[$key] = $fn;
    }

    /** @param callable(array<string,mixed>&):void $fn */
    public function registerAction(string $key, callable $fn): void
    {
        $this->actions[$key] = $fn;
    }

    /** @param callable(array<string,mixed>&):void $fn */
    public function registerHook(string $key, callable $fn): void
    {
        $this->hooks[$key] = $fn;
    }

    public function hasGuard(string $key): bool
    {
        return isset($this->guards[$key]);
    }

    public function hasAction(string $key): bool
    {
        return isset($this->actions[$key]);
    }

    public function hasHook(string $key): bool
    {
        return isset($this->hooks[$key]);
    }

    public function clearWorkflowHandlers(): void
    {
        $this->guards = [];
        $this->actions = [];
        $this->hooks = [];
    }

    /**
     * @param  array{name:string,initialState:string,states:array<string,mixed>}  $definition
     * @return array<string,mixed>
     */
    public function createWorkflow(array $definition): array
    {
        $res = $this->resolveStore()->create('workflows', [
            'name' => $definition['name'],
            'initialState' => $definition['initialState'],
            'states' => json_encode($definition['states'], JSON_THROW_ON_ERROR),
        ]);

        return self::toWorkflow($res['data'] ?? []);
    }

    /** @return array<string,mixed>|null */
    public function getWorkflow(string $workflowId): ?array
    {
        $row = $this->resolveStore()->findById('workflows', $workflowId);

        return $row !== null ? self::toWorkflow($row) : null;
    }

    /** @return list<array<string,mixed>> */
    public function listWorkflows(): array
    {
        $rows = $this->resolveStore()->findMany('workflows', [
            'orderBy' => [['field' => 'createdAt', 'direction' => 'desc']],
        ]);

        return array_map(self::toWorkflow(...), $rows);
    }

    /**
     * @param  array<string,mixed>|null  $data
     * @return array<string,mixed>
     */
    public function startInstance(string $workflowId, ?array $data = null): array
    {
        $store = $this->resolveStore();
        $workflowRow = $store->findById('workflows', $workflowId);
        if ($workflowRow === null) {
            throw new RuntimeException("Workflow '{$workflowId}' not found");
        }
        $res = $store->create('workflow_instances', [
            'workflowId' => $workflowId,
            'state' => $workflowRow['initialState'] ?? '',
            'data' => json_encode($data ?? [], JSON_THROW_ON_ERROR),
        ]);

        return self::toWorkflowInstance($res['data'] ?? []);
    }

    /** @return array<string,mixed>|null */
    public function getInstance(string $instanceId): ?array
    {
        $row = $this->resolveStore()->findById('workflow_instances', $instanceId);

        return $row !== null ? self::toWorkflowInstance($row) : null;
    }

    /**
     * @param  array<string,mixed>|null  $data
     * @return array<string,mixed>
     */
    public function transition(string $instanceId, string $action, ?array $data = null): array
    {
        $store = $this->resolveStore();
        $instanceRow = $store->findById('workflow_instances', $instanceId);
        if ($instanceRow === null) {
            throw new RuntimeException("Workflow instance '{$instanceId}' not found");
        }
        $workflowId = is_string($instanceRow['workflowId'] ?? null) ? $instanceRow['workflowId'] : '';
        $workflowRow = $store->findById('workflows', $workflowId);
        if ($workflowRow === null) {
            throw new RuntimeException("Workflow '{$workflowId}' not found");
        }

        $states = self::parseMaybeJson($workflowRow['states'] ?? '{}');
        $fromState = is_string($instanceRow['state'] ?? null) ? $instanceRow['state'] : '';
        $currentState = is_array($states[$fromState] ?? null) ? $states[$fromState] : null;
        if ($currentState === null) {
            throw new RuntimeException("State '{$fromState}' not found in workflow definition");
        }
        $transitions = is_array($currentState['transitions'] ?? null) ? $currentState['transitions'] : [];
        $transitionDef = is_array($transitions[$action] ?? null) ? $transitions[$action] : null;
        if ($transitionDef === null) {
            throw new RuntimeException("Action '{$action}' is not available from state '{$fromState}'");
        }

        $toState = is_string($transitionDef['target'] ?? null) ? $transitionDef['target'] : '';
        $existingData = self::parseMaybeJson($instanceRow['data'] ?? '{}');
        $mergedData = $data !== null ? array_merge($existingData, $data) : $existingData;
        $context = [
            'instanceId' => $instanceId,
            'workflowId' => $workflowId,
            'action' => $action,
            'fromState' => $fromState,
            'toState' => $toState,
            'data' => $mergedData,
            'workflow' => self::toWorkflow($workflowRow),
        ];

        $guardKey = is_string($transitionDef['guard'] ?? null) && $transitionDef['guard'] !== '' ? $transitionDef['guard'] : null;
        if ($guardKey !== null) {
            $guardFn = $this->guards[$guardKey] ?? null;
            if ($guardFn === null) {
                throw new RuntimeException("Guard '{$guardKey}' is referenced by this transition but no handler is registered. Register it with registerGuard('{$guardKey}', fn).");
            }
            if (! $guardFn($context)) {
                throw new WorkflowGuardRejectedError($instanceId, $action, $guardKey);
            }
        }

        $targetState = is_array($states[$toState] ?? null) ? $states[$toState] : null;
        $onExitFn = $this->resolveHook('onExit', is_string($currentState['onExit'] ?? null) ? $currentState['onExit'] : null);
        $actionFn = $this->resolveAction(is_string($transitionDef['action'] ?? null) ? $transitionDef['action'] : null);
        $onEnterFn = $this->resolveHook('onEnter', is_array($targetState) && is_string($targetState['onEnter'] ?? null) ? $targetState['onEnter'] : null);

        if ($onExitFn !== null) {
            $onExitFn($context);
        }
        if ($actionFn !== null) {
            $actionFn($context);
        }
        if ($onEnterFn !== null) {
            $onEnterFn($context);
        }

        $now = gmdate('Y-m-d\TH:i:s.000\Z');
        $finalData = is_array($context['data'] ?? null) ? $context['data'] : [];
        $store->updateById('workflow_instances', $instanceId, [
            'state' => $toState,
            'data' => json_encode($finalData, JSON_THROW_ON_ERROR),
            'updatedAt' => $now,
        ]);
        $store->create('workflow_events', [
            'instanceId' => $instanceId,
            'action' => $action,
            'fromState' => $fromState,
            'toState' => $toState,
            'data' => $data !== null ? json_encode($data, JSON_THROW_ON_ERROR) : null,
        ]);

        return [
            'id' => $instanceRow['id'] ?? $instanceId,
            'workflowId' => $workflowId,
            'state' => $toState,
            'data' => $finalData,
            'createdAt' => $instanceRow['createdAt'] ?? '',
            'updatedAt' => $now,
        ];
    }

    public function getState(string $instanceId): string
    {
        $row = $this->resolveStore()->findById('workflow_instances', $instanceId);
        if ($row === null) {
            throw new RuntimeException("Workflow instance '{$instanceId}' not found");
        }

        return is_string($row['state'] ?? null) ? $row['state'] : '';
    }

    /** @return list<array<string,mixed>> */
    public function getHistory(string $instanceId): array
    {
        $rows = $this->resolveStore()->findMany('workflow_events', [
            'where' => [['field' => 'instanceId', 'operator' => '=', 'value' => $instanceId]],
            'orderBy' => [['field' => 'createdAt', 'direction' => 'asc']],
        ]);

        return array_map(self::toWorkflowEvent(...), $rows);
    }

    /** @return list<string> */
    public function getAvailableActions(string $instanceId): array
    {
        $store = $this->resolveStore();
        $instanceRow = $store->findById('workflow_instances', $instanceId);
        if ($instanceRow === null) {
            throw new RuntimeException("Workflow instance '{$instanceId}' not found");
        }
        $workflowId = is_string($instanceRow['workflowId'] ?? null) ? $instanceRow['workflowId'] : '';
        $workflowRow = $store->findById('workflows', $workflowId);
        if ($workflowRow === null) {
            throw new RuntimeException("Workflow '{$workflowId}' not found");
        }
        $states = self::parseMaybeJson($workflowRow['states'] ?? '{}');
        $state = is_string($instanceRow['state'] ?? null) ? $instanceRow['state'] : '';
        $currentState = is_array($states[$state] ?? null) ? $states[$state] : null;
        if ($currentState === null || ! is_array($currentState['transitions'] ?? null)) {
            return [];
        }

        return array_map('strval', array_keys($currentState['transitions']));
    }

    /** @return (callable(array<string,mixed>&):void)|null */
    private function resolveAction(?string $key): ?callable
    {
        if ($key === null || $key === '') {
            return null;
        }
        $fn = $this->actions[$key] ?? null;
        if ($fn === null) {
            throw new RuntimeException("Action handler '{$key}' is referenced by this transition but no handler is registered. Register it with registerAction('{$key}', fn).");
        }

        return $fn;
    }

    /** @return (callable(array<string,mixed>&):void)|null */
    private function resolveHook(string $kind, ?string $key): ?callable
    {
        if ($key === null || $key === '') {
            return null;
        }
        $fn = $this->hooks[$key] ?? null;
        if ($fn === null) {
            throw new RuntimeException("{$kind} hook '{$key}' is referenced by this state but no handler is registered. Register it with registerHook('{$key}', fn).");
        }

        return $fn;
    }

    private function resolveStore(): DataStore
    {
        if ($this->store instanceof DataStore) {
            return $this->store;
        }

        return (new Database($this->store))->getStore();
    }

    /** @return array<string,mixed> */
    private static function parseMaybeJson(mixed $value): array
    {
        if (is_string($value)) {
            $decoded = json_decode($value, true, 512, JSON_THROW_ON_ERROR);

            return is_array($decoded) ? $decoded : [];
        }

        return is_array($value) ? $value : [];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function toWorkflow(array $row): array
    {
        return [
            'id' => $row['id'] ?? '',
            'name' => $row['name'] ?? '',
            'initialState' => $row['initialState'] ?? '',
            'states' => self::parseMaybeJson($row['states'] ?? '{}'),
            'createdAt' => $row['createdAt'] ?? '',
            'updatedAt' => $row['updatedAt'] ?? '',
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function toWorkflowInstance(array $row): array
    {
        return [
            'id' => $row['id'] ?? '',
            'workflowId' => $row['workflowId'] ?? '',
            'state' => $row['state'] ?? '',
            'data' => self::parseMaybeJson($row['data'] ?? '{}'),
            'createdAt' => $row['createdAt'] ?? '',
            'updatedAt' => $row['updatedAt'] ?? '',
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function toWorkflowEvent(array $row): array
    {
        $event = [
            'id' => $row['id'] ?? '',
            'instanceId' => $row['instanceId'] ?? '',
            'action' => $row['action'] ?? '',
            'fromState' => $row['fromState'] ?? '',
            'toState' => $row['toState'] ?? '',
            'createdAt' => $row['createdAt'] ?? '',
        ];
        if (! empty($row['data'])) {
            try {
                $event['data'] = self::parseMaybeJson($row['data']);
            } catch (Throwable) {
                // Ignore malformed JSON.
            }
        }

        return $event;
    }
}
