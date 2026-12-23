## Project memory (Recall)
If `.recall/` exists in the workspace (skip for trivial edits):
- New chat: read `.recall/PASSPORT.md` & `.recall/CURRENT_STATE.md` once.
- Past decisions/bugs: `recall context "<topic>"`
- Locate symbol/file: `recall where <name>`
- Save durable decision/fix: `recall remember "<text>" -t "<title>" --type <decision|convention|lesson|bugfix|failed_approach>`
Never store secrets. Session hooks sync locally with zero network calls.
