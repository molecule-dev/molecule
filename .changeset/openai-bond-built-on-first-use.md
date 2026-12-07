---
'@molecule/api-bonds-default-express': patch
---

An app bonded to OpenAI chat through `setupAiOpenai()` starts without `OPENAI_API_KEY`: the provider is built on its first use, so a missing key fails the first call that needs it instead of the boot. A chat provider bonded through `setupAiOpenai()` or `setupAiAnthropic()` is also the default one, so `hasProvider()` and `validateBonds()` see it.
