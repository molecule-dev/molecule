# Whistle speech for Go

Whistle transcribes WAV audio and streams PCM16 audio using the local Cactus Needle WASM engine. It supports English, German, French, Spanish, Italian, Dutch, and Polish. Audio stays on the machine, and the worker uses no API key.

Install `@molecule/api-ai-speech-whistle@1.1.5` in a dedicated Node project. Place the compatible `needle.js`, `needle.wasm`, and `whistle.cact` files on disk. `OpenNeedle` takes file paths and loads the model on first use. Provide application-owned assets because the engine executes the JavaScript glue. The pinned vendor files used by the Go cross-runtime test are available from [Needle3](https://huggingface.co/Cactus-Compute/needle3/tree/d6c7d6a2e9655505e0f8e23339356dd1705900eb/wasm) and [Whistle](https://huggingface.co/Cactus-Compute/whistle/tree/88cb00eeb8928ddbcd410b491584f938ba030b07).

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
