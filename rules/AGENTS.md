## Project memory (Recall)
If `.recall/` exists in the workspace (skip for trivial edits):
- New chat: `SessionStart` injects a snapshot; read `.recall/PASSPORT.md` & `.recall/CURRENT_STATE.md` only if needed.
- Past decisions/bugs: `recall context "<topic>"` or `--file <path>`
- Locate symbol/file: `recall where <name>`
- Save durable decision/fix: `recall remember "<text>" -t "<title>" --type <decision|convention|lesson|bugfix|failed_approach>`
If a memory conflicts with live code, trust live code and supersede it (`recall supersede <old> <new>`). Never store secrets.
