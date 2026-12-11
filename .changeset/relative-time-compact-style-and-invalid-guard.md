---
'@molecule/app-relative-time-react': patch
'@molecule/app-relative-time-vue': patch
'@molecule/app-relative-time-svelte': patch
'@molecule/app-relative-time-solid': patch
'@molecule/app-relative-time-angular': patch
---

Add `short`, `narrow`, and `compact` formatting styles (`formatStyle` prop on `RelativeTime`) and safely return an empty string instead of throwing or producing `NaN` on invalid dates.
