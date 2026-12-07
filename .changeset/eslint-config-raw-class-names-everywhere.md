---
'@molecule/eslint-config': major
---

`no-raw-class-names` reads every place a class name can be written and asks the workspace's own Tailwind build which names are classes, so it now runs in every workspace and leaves an app's own class names alone.
