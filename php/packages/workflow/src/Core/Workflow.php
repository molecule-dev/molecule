<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Workflow extends Service
{
    protected function category(): string
    {
        return 'workflow';
    }

    protected function missing(): string
    {
        return "Workflow provider not configured. Bond one first using bond('workflow', provider).";
    }

    public function createWorkflow(mixed $definition): mixed
    {
        return $this->forward('createWorkflow', $definition);
    }

    public function getWorkflow(mixed $workflowId): mixed
    {
        return $this->forward('getWorkflow', $workflowId);
    }

    public function listWorkflows(): mixed
    {
        return $this->forward('listWorkflows');
    }

    public function startInstance(mixed $workflowId, mixed $data = null): mixed
    {
        return $this->forward('startInstance', $workflowId, $data);
    }

    public function getInstance(mixed $instanceId): mixed
    {
        return $this->forward('getInstance', $instanceId);
    }

    public function transition(mixed $instanceId, mixed $action, mixed $data = null): mixed
    {
        return $this->forward('transition', $instanceId, $action, $data);
    }

    public function getState(mixed $instanceId): mixed
    {
        return $this->forward('getState', $instanceId);
    }

    public function getHistory(mixed $instanceId): mixed
    {
        return $this->forward('getHistory', $instanceId);
    }

    public function getAvailableActions(mixed $instanceId): mixed
    {
        return $this->forward('getAvailableActions', $instanceId);
    }
}
