---
'@molecule/app-ui': minor
'@molecule/app-ui-tailwind': minor
'@molecule/app-ui-tailwind-glass': patch
'@molecule/app-ui-nativewind': patch
'@molecule/app-icons': patch
---

The class map gains typed style primitives for spacing, layout, size, type, theme colours, surfaces, effects and motion, each available under a condition through `cm.when(...)`.
`classesUsedIn` reads the classes a source file's class-map calls return, for a build that hands them to its styling tool.
`classCallSource` reads a class back into the call that returns it, so a lint rule can name that call for a class written as text and write it in its place.
`classesUsedIn` reads an argument written `undefined` as the optional argument it stands for, so a call like `cm.borderWidth(undefined, 'bottom')` builds.
A negative fraction of the parent's size (`-top-1/5`) is a length the typed primitives take.
`theme.css` is the molecule theme on its own; `base.css` imports it and adds the list of every value a primitive can return, which only a build that cannot read the calls needs.
A colour argument takes a colour of the standard palette (`emerald-500`), a colour the app declares in `src/app-colors.d.ts` (`tile-absent`), a CSS variable read where the element sits (`{ var: '--chart-color' }`) and `inherit`.
`classCallSource` reads a class that names a colour of the app's when it is given the app's colour names.
`classCallSource` reads a class written another way (`flex-shrink-0` for `shrink-0`) when it is told that the app's own build gives both spellings one rule.
An interface an app augments with its own names, such as `CustomIconNames`, is declared the way TypeScript documents it.
A condition names several states at once (`on: ['disabled', 'hover']`), the parts drawn before or after the content (`part: 'before'`), a list item's marker, right-to-left text, print, and the element's children (`children: true`).
The class map gains `content`, `scrollMargin`, `tableBorders`, `snapType`, `snapAlign`, `snapStrictness`, `gridTemplate`, `gridAutoTracks`, `cornerRadii`, `fillNone`, `strokeWidth`, `notItalic`, `textWrap`, `ringInset`, `bgGradient` and `appStyle`.
`shadow` takes a shadow described by its parts, inside the edge (`inset`) and at a share of its colour (`alpha`); `strokeColor` and `divider` take a share and a width; `fontWeight` takes a number; `gap`, `sp` and `lineHeight` take a number with its unit; a colour may be a hex number.
`opacity` and `brightness` take a whole percent, and a fraction written as a literal no longer compiles, since the build would read it as that percent of one.
`fontFamily` takes a font family the app declares in `src/app-fonts.d.ts`; `appStyle` names a style the app declares in `src/app-styles.d.ts`.
`appNamesIn` reads the colours, font families and styles an app declares out of its declaration files, and `classesUsedIn` takes them, so a call that does not write such a name out stands for the declared ones too.
`classCallSource` takes what the app declares, and reads a font family by its variable and a colour at a share of a whole written as a mix towards transparent.
`DRAWS_NOTHING` names the classes the Tailwind build accepts that draw nothing on their own (`transform`, `filter`, `backdrop-filter`), and a font family whose name has a space in it is written as a class writes a space (`font-['Noto_Sans_JP']`).
The spacing scale takes the half steps from four and a half to eleven and a half, and `sp` takes a margin of a logical side (`ms`, `me`), as the text's direction reads it.
`classCallSource` reads a class with a minus in front of a value in brackets (`-top-[10%]`) and a text in double quotes (`content-[""]`) as the call for the way the class map writes it, when the app's build says the two are one rule.
