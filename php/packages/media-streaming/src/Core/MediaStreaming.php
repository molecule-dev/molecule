<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class MediaStreaming extends Service
{
    protected function category(): string
    {
        return 'media-streaming';
    }

    protected function missing(): string
    {
        return "Media streaming provider not configured. Bond one first using bond('media-streaming', provider).";
    }

    public function createStream(mixed $input, mixed $options = null): mixed
    {
        return $this->forward('createStream', $input, $options);
    }

    public function transcode(mixed $input, mixed $profiles): mixed
    {
        return $this->forward('transcode', $input, $profiles);
    }

    public function generateManifest(mixed $segments, mixed $options = null): mixed
    {
        return $this->forward('generateManifest', $segments, $options);
    }

    public function getSegment(mixed $streamId, mixed $segmentIndex): mixed
    {
        return $this->forward('getSegment', $streamId, $segmentIndex);
    }
}
