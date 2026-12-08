---
'@molecule/eslint-config': major
---

`no-raw-class-names` reads every place a class name can be written and asks the workspace's own Tailwind build which names are classes, so it now runs in every workspace and leaves an app's own class names alone.
Its `all-and-tailwind` mode holds a package source to both readings at once: every class name in a class position, and the build's class names wherever else they hide, such as the values of a tone map.
A report also names the class-map calls that return its classes, read from the workspace's own `@molecule/app-ui-tailwind`, and `eslint --fix` writes them wherever that cannot change what renders.
The fix writes a class list as the arguments of the class map's own composer and declares `const cm = getClassMap()` at the top of the function that needs it; in a value the module builds as it loads it writes nothing, since the app has no class map yet.
It writes only where the string is class text by where it sits, or by the name of what holds it and is not a single bare word: a string that only looks like a class list is named and left, since its shape cannot say what it is for.
A new rule, `molecule-local/no-class-map-at-module-load`, reports a `getClassMap()` that runs as its module loads, which throws when the app starts.
The fix keeps the whitespace that joins a class list to the value beside it (`cm.sp('p', 4) + ' ' + tone`), and writes a list the app's class composer would change joined as it stood.
The fix and the call it names read a colour the app defines once the app declares it in `src/app-colors.d.ts`; until then the report names the declaration to add.
