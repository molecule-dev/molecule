---
'@molecule/app-ui': patch
'@molecule/app-ide-panel-logic': patch
---

Use GPU-composited CSS transform and opacity animations for the molecule spinner mark and IDE chat user-message accent stripe to eliminate per-frame CPU/GPU rasterization.
