---
'@molecule/app-solid': major
---

Makes chat, AI models and push optional for apps using the framework binding.

Migrate chat to `import { useChat } from '@molecule/app-solid/chat'`. Use `@molecule/app-solid/ai-models` for model selection and `@molecule/app-solid/push` for push. Wire chat with its dedicated provider and import agent identity defaults from `@molecule/app-ai-chat`.
