# Ephoto

A local, private RAW photo editor (Lightroom-class) built around the Fujifilm X-T3. Runs on the owner's
Mac/Windows/Linux machine: Python server on 127.0.0.1 + a WebGL2 app in the browser window. No cloud, no telemetry.

- Read `docs/ARCHITECTURE.md` first (pipeline order, spaces, ownership), then `docs/API.md`.
- Contracts: `web/src/types/*.ts`, `web/src/engine/types.ts`, `web/src/api/client.ts`. Change them deliberately and keep server + client + docs in step.
- Edits are non-destructive JSON. Never write to an original photo file.
- One renderer: the GPU engine draws the editor, thumbnails, preset previews and exports. Never add a second implementation of the look of a photo.
- UI: tokens in `web/src/styles/tokens.css`, controls in `web/src/ui/kit.tsx`. Neutral greys, one amber accent. Plain, specific wording; sentence case.

## Commands
- Run the app: `./start.sh` (or `start.command` / `start.bat`); dev: `python -m ephoto --dev` in `server/` + `npm run dev` in `web/`
- Server tests: `cd server && python -m pytest -q`   Web: `cd web && npm run typecheck && npm test`
- `cd web && npm run build` writes `server/ephoto/static`, which IS committed so users never need Node.
- Mac app: `mac/` (`build.sh` needs a Mac; GitHub builds and tests it, `.github/workflows/mac-app.yml`). Tag `v…` to release.
- Sample RAFs go in `/samples` (git-ignored; tests that need them must skip when absent).
