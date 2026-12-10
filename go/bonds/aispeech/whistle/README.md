# Whistle speech for Go

Whistle transcribes WAV audio and streams PCM16 audio using the local Cactus Needle WASM engine. It supports English, German, French, Spanish, Italian, Dutch, and Polish. Audio stays on the machine, and the worker uses no API key.

Install `@molecule/api-ai-speech-whistle@1.1.5` in a dedicated Node project. Run `whistle.PreparePinnedAssets(ctx, directory)` during provisioning to download or verify the engine and model in that application-owned directory. The function checks the SHA-256 of each file before publishing it. A verified cache works offline. `OpenNeedle` takes file paths and loads the model on first use. Provide trusted assets when supplying your own paths because the engine executes the JavaScript glue. [Needle3 release](https://huggingface.co/Cactus-Compute/needle3/tree/d6c7d6a2e9655505e0f8e23339356dd1705900eb/wasm) · [Whistle release](https://huggingface.co/Cactus-Compute/whistle/tree/88cb00eeb8928ddbcd410b491584f938ba030b07)

Use `whistle.PrepareAssetSources` to provision from a public HTTPS mirror. Supply the SHA-256 digests for any files that differ from the pinned release. The checksum set selects a release directory in the application cache. If you supply an engine URL, `needle.wasm` defaults to the same directory as the engine script.

```go
engine, err := whistle.OpenNeedle(whistle.NeedleConfig{
    NodeDir:     "/var/lib/my-app/whistle",
    EnginePath:  "/var/lib/my-app/whistle/needle.js",
    WASMPath:    "/var/lib/my-app/whistle/needle.wasm",
    WeightsPath: "/var/lib/my-app/whistle/whistle.cact",
})
if err != nil {
    return err
}
defer engine.Close()

runtime, err := whistle.NewRuntime(engine)
if err != nil {
    return err
}
provider, err := whistle.New(whistle.Config{Runtime: runtime})
if err != nil {
    return err
}
config.Speech = provider
```

Keep the engine open for the application's lifetime. Providers sharing it use one runtime so active streams cannot interleave. Call `Close` during shutdown to stop and reap the worker.
