# Ephoto

A private photo editor for RAW files, built around the Fujifilm X-T3. It runs on your own computer: no account, no subscription, no uploads. Your original files are never changed.

## Install and start

### Mac (macOS 13 or newer)

Open **Terminal**, paste this line and press Return:

```bash
curl -fsSL https://github.com/kbsmithpj-ai/Ephoto/releases/latest/download/install.sh | bash
```

It puts **Ephoto** in your Applications folder and opens it. The first start downloads what Ephoto needs (about 150 MB), once. After that open it like any other app. To update, paste the same line again. Your library stays as it is.

Ephoto isn't signed with a paid Apple developer account. Downloaded with the line above, it opens straight away. If you download `Ephoto-mac.zip` in a browser instead, macOS refuses the first time: go to **System Settings → Privacy & Security**, scroll down and choose **Open Anyway**.

### Windows (10 or 11, 64-bit) and Linux

1. On this page choose **Code → Download ZIP**, unpack it, and put the folder somewhere permanent (or `git clone` it).
2. Open `start.bat` on Windows (if SmartScreen appears, choose **More info → Run anyway**), or run `./start.sh` on Linux.

The first start downloads what Ephoto needs into its own folder. Ephoto then opens in its own window, using Chrome or Edge when you have one of them, otherwise your default browser. Keep the small text window open while you work, and close it to quit. `start.command` does the same on a Mac.

You don't need to install Python yourself on any of them.

## Everyday use

| I want to… | Do this |
|---|---|
| Bring in photos | Drop photos or folders anywhere on the window (or click **Drop photos here** in the Library) and name the folder they go into: Ephoto keeps a copy and shows them, ready to edit. Or press **Import** to use them where they are, or copy them into a folder you name or a folder for each day |
| Sort a shoot quickly | Arrow keys, `P` pick, `X` reject, `1`–`5` stars |
| Edit a photo | Select it and press `D` |
| Use a one-click style | **Presets** and **Looks** on the left. Hover to preview, click to apply |
| Remove a blemish | Press `Q` and click it. Drag to brush over a scratch or stray hair |
| Remove all blemishes | `Q` → **Find skin blemishes** or **Sensor dust** → check the circles → **Erase** |
| Remove blemishes from a whole group | Select the photos and press `Q` in the library, or choose **Remove blemishes**. Check the sample, set the sensitivity, then **Remove**. One Undo puts them all back |
| Remove a larger object | `Q` → **Erase object** → brush over it |
| Edit only part of a photo | **Mask**: subject, sky, skin, object, brush, gradient, brightness or color |
| Edit a whole group at once | Select the photos and press `Shift+R` → choose a recipe → **Apply**. Undo puts them back, except photos you have edited since |
| Make my own recipe | Edit one photo, right-click it → **New recipe from this edit** |
| Edit one photo, then give its look to many | Edit it, then **Apply to others** (`⌘⇧S`, or `Ctrl+Shift+S`). Choose the selected photos, the ones taken around the same time, or everything in view, check the preview, and apply. Brightness and white balance are fitted to each photo, and undo puts them all back |
| Copy exact settings from one photo to another | `⌘C` on the one, `⌘V` on the others |
| Export | Select photos → **Export** |
| Send finished photos to Google Drive | Install [Google Drive for desktop](https://www.google.com/drive/download/) and sign in, once. Then **Export** → **Google Drive**. They go into an `Ephoto` folder in My Drive, and Google's app uploads them. Ephoto remembers the choice for next time |
| Make all text and tools bigger or smaller | `⌘ +` and `⌘ −`, back to normal with `⌘ 0` (`Ctrl` on Windows and Linux). On a Mac it is in the **View** menu too, up to three times the normal size. When there is only room for one side panel, the panel buttons in the toolbar switch between them |
| Fill the window with the photo, in Develop | Double-click the photo; again or `Esc` to go back |
| Zoom in on the photo | `Z`, or `+` and `−` in Develop |
| See every shortcut | `?` |

The film looks are Ephoto's own interpretations of the Fujifilm simulations. They are close in spirit, not identical to the camera.

## Where things are kept

Your library, edits and daily backups of them live in an `Ephoto` folder in your home folder. Photos stay where you put them. Deleting the app or the program folder does not delete your library. On a Mac the downloaded parts are in `~/Library/Application Support/Ephoto`.

Optional AI add-ons (cleaner subject masks, click-to-select objects, better large-object removal) can be downloaded in Settings. They run on your computer too.

## Not included

Maps, books, slideshows, printing, cloud sync, tethered shooting, HDR merge and panoramas.

## For developers

See `CLAUDE.md`, `docs/ARCHITECTURE.md`, `docs/API.md` and `docs/COLOR.md`. Bundled neural nets and their licences are listed in `server/ephoto/models/README.md`.
