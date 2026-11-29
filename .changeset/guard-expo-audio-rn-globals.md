---
'@molecule/app-audio-recording-expo': patch
---

Guard `TextDecoder` and `ReadableStream` usage in recorded file helpers so React Native runtimes without those globals throw a clear error.
