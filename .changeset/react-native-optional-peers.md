---
'@molecule/app-react-native': major
---

Uses React binding 5 and moves chat, AI models and push out of the package root.

Migrate chat to `import { useChat } from '@molecule/app-react-native/chat'`. Use `@molecule/app-react-native/ai-models` for model selection and `@molecule/app-react-native/push` for push.
