---
'@molecule/api-email-templates': patch
---

Escape every variable in the html body, so a name or a note that a person typed shows as text and never as markup inside the app's email. A value used as a link must be a web address, or the link goes nowhere.
