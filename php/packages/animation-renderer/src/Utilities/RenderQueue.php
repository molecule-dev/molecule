<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use RuntimeException;
use stdClass;
use Throwable;
use TypeError;

/**
 * In-process job queue for animation rendering.
 *
 * @phpstan-type RenderResult array{buffer:string,contentType:string,extension:string,frameCount:int}
 * @phpstan-type ResolvedRenderOptions array{
 *   format:string,
 *   width:int|float,
 *   height:int|float,
 *   fps:int|float,
 *   totalFrames:int,
 *   resolution?:array{width:int|float,height:int|float},
 *   jobId?:string
 * }
 * @phpstan-type RenderJob array{
 *   id:string,
 *   status:string,
 *   format:string,
 *   totalFrames:int,
 *   framesRendered:int,
 *   result?:RenderResult,
 *   error?:string
 * }
 * @phpstan-type RenderJobSnapshot array{
 *   id:string,
 *   status:string,
 *   format:string,
 *   totalFrames:int,
 *   framesRendered:int,
 *   contentType?:string,
 *   extension?:string,
 *   error?:string
 * }
 */
final class RenderQueue
{
    /** @var array<string,array{job:RenderJob,doc:array<string,mixed>,options:ResolvedRenderOptions,signal:stdClass}> */
    private array $jobs = [];

    /** @var list<string> */
    private array $waiting = [];

    private int $running = 0;

    private readonly int $concurrency;

    /** @var callable(array<string,mixed>,ResolvedRenderOptions,stdClass,callable(int):void):RenderResult */
    private $runner;

    private readonly bool $defer;

    /**
     * @param  array{
     *   concurrency?:int,
     *   runner:callable(array<string,mixed>,ResolvedRenderOptions,stdClass,callable(int):void):RenderResult,
     *   defer?:bool
     * }  $options
     */
    public function __construct(array $options)
    {
        $concurrency = $options['concurrency'] ?? 1;
        if ($concurrency < 1) {
            throw new TypeError('Animation renderer concurrency must be positive');
        }
        $this->concurrency = $concurrency;
        $this->runner = $options['runner'];
        $this->defer = $options['defer'] ?? false;
    }

    /**
     * @param  array<string,mixed>  $doc
     * @param  ResolvedRenderOptions  $options
     * @return RenderJob
     */
    public function submit(array $doc, array $options, string $id): array
    {
        if (isset($this->jobs[$id])) {
            throw new RuntimeException('An animation job already uses that id');
        }
        $signal = new stdClass;
        $signal->aborted = false;

        $job = [
            'id' => $id,
            'status' => 'queued',
            'format' => $options['format'],
            'totalFrames' => $options['totalFrames'],
            'framesRendered' => 0,
        ];

        $this->jobs[$id] = [
            'job' => $job,
            'doc' => $doc,
            'options' => $options,
            'signal' => $signal,
        ];
        $this->waiting[] = $id;
        if (! $this->defer) {
            $this->dispatch();
        }

        return $this->jobs[$id]['job'];
    }

    /** @return RenderJobSnapshot|null */
    public function snapshot(string $id): ?array
    {
        if (! isset($this->jobs[$id])) {
            return null;
        }
        $job = $this->jobs[$id]['job'];
        $snap = [
            'id' => $job['id'],
            'status' => $job['status'],
            'format' => $job['format'],
            'totalFrames' => $job['totalFrames'],
            'framesRendered' => $job['framesRendered'],
        ];
        if (isset($job['result'])) {
            $snap['contentType'] = $job['result']['contentType'];
            $snap['extension'] = $job['result']['extension'];
        }
        if (isset($job['error']) && $job['error'] !== '') {
            $snap['error'] = $job['error'];
        }

        return $snap;
    }

    /** @return RenderResult|null */
    public function result(string $id): ?array
    {
        return $this->jobs[$id]['job']['result'] ?? null;
    }

    public function cancel(string $id): bool
    {
        if (! isset($this->jobs[$id])) {
            return false;
        }
        $status = $this->jobs[$id]['job']['status'];
        if ($status === 'complete' || $status === 'cancelled' || $status === 'failed') {
            return false;
        }
        $this->jobs[$id]['job']['status'] = 'cancelled';
        $this->jobs[$id]['signal']->aborted = true;
        $idx = array_search($id, $this->waiting, true);
        if ($idx !== false) {
            array_splice($this->waiting, (int) $idx, 1);
        }

        return true;
    }

    public function dispatch(): void
    {
        while ($this->running < $this->concurrency && $this->waiting !== []) {
            $id = array_shift($this->waiting);
            if (! isset($this->jobs[$id])) {
                continue;
            }
            if ($this->jobs[$id]['job']['status'] === 'cancelled') {
                continue;
            }
            $this->running++;
            $this->jobs[$id]['job']['status'] = 'rendering';
            try {
                $result = ($this->runner)(
                    $this->jobs[$id]['doc'],
                    $this->jobs[$id]['options'],
                    $this->jobs[$id]['signal'],
                    function (int $frame) use ($id): void {
                        if ($this->jobs[$id]['job']['status'] === 'rendering') {
                            $this->jobs[$id]['job']['framesRendered'] = $frame;
                        }
                    }
                );
                if ($this->jobs[$id]['job']['status'] !== 'cancelled') {
                    $this->jobs[$id]['job']['status'] = 'complete';
                    $this->jobs[$id]['job']['result'] = $result;
                    $this->jobs[$id]['job']['framesRendered'] = $this->jobs[$id]['options']['totalFrames'];
                }
            } catch (Throwable $err) {
                if ($this->jobs[$id]['job']['status'] !== 'cancelled') {
                    $this->jobs[$id]['job']['status'] = 'failed';
                    $this->jobs[$id]['job']['error'] = $err->getMessage();
                }
            } finally {
                $this->running--;
            }
        }
    }
}
