# Ephoto

A private photo editor for RAW files, built around the Fujifilm X-T3. It runs on your own computer: no account, no subscription, no uploads. Your original files are never changed.

## Install and start

1. On this page choose **Code → Download ZIP**, unpack it, and put the folder somewhere permanent (or `git clone` it).
2. Open the start file for your computer:
   - **Mac** (macOS 13 or newer): `start.command`. The first time, macOS may refuse to open it because it came from the internet. Go to **System Settings → Privacy & Security**, scroll down and choose **Open Anyway**, then open it again.
   - **Windows** (10 or 11, 64-bit): `start.bat`. If SmartScreen appears, choose **More info → Run anyway**.
   - **Linux**: `./start.sh`
3. The first start downloads what Ephoto needs (about 150 MB) into its own folder. After that it starts in a second or two. You don't need to install Python yourself.

Ephoto opens in its own window. It uses Chrome or Edge when you have one of them, otherwise your default browser. Safari and Firefox work too. Keep the small text window open while you work, and close it to quit.

## Everyday use

| I want to… | Do this |
|---|---|
| Bring in photos | **Import** (or drop files on the window). Use them where they are, or copy them from the card into dated folders |
| Sort a shoot quickly | Arrow keys, `P` pick, `X` reject, `1`–`5` stars |
| Edit a photo | Select it and press `D` |
| Use a one-click style | **Presets** and **Looks** on the left. Hover to preview, click to apply |
| Remove a blemish | Press `Q` and click it. Drag to brush over a scratch or stray hair |
| Remove all blemishes | `Q` → **Find skin blemishes** or **Sensor dust** → check the circles → **Erase** |
| Remove a larger object | `Q` → **Erase object** → brush over it |
| Edit only part of a photo | **Mask**: subject, sky, skin, object, brush, gradient, brightness or color |
| Edit a whole group at once | Select the photos and press `Shift+R` → choose a recipe → **Apply**. Undo puts them back, except photos you have edited since |
| Make my own recipe | Edit one photo, right-click it → **New recipe from this edit** |
| Copy one photo's settings to others | Select them all, click the finished one so it is highlighted → **Sync settings** |
| Export | Select photos → **Export** |
| See every shortcut | `?` |

The film looks are Ephoto's own interpretations of the Fujifilm simulations. They are close in spirit, not identical to the camera.

## Where things are kept

Your library, edits and daily backups of them live in an `Ephoto` folder in your home folder. Photos stay where you put them. Deleting the program folder does not delete your library.

Optional AI add-ons (cleaner subject masks, click-to-select objects, better large-object removal) can be downloaded in Settings. They run on your computer too.

## Not included

Maps, books, slideshows, printing, cloud sync, tethered shooting, HDR merge and panoramas.

## For developers

See `CLAUDE.md`, `docs/ARCHITECTURE.md`, `docs/API.md` and `docs/COLOR.md`. Bundled neural nets and their licences are listed in `server/ephoto/models/README.md`.
