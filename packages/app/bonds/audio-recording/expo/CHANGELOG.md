# @molecule/app-audio-recording-expo

## 1.0.1

### Patch Changes

- Guard `TextDecoder` and `ReadableStream` usage in recorded file helpers so React Native runtimes without those globals throw a clear error.
