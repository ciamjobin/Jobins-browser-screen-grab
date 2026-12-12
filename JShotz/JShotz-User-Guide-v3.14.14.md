# JShotz User Guide

**Version 3.14.14**

JShotz is a browser extension for Chrome, Edge, and Firefox that records a browsing flow as clean
screenshots and exports PDF or Word documents. Each document shows the action time above its image
and recorder attribution in the footer, with an optional table of API calls captured under each
step. It's built for documenting test flows, support tickets, and step-by-step evidence of what
happened in a browser session.

---

## Before you begin

- Record ordinary web pages. Browsers protect internal pages such as `chrome://` and extension
  store pages, so JShotz cannot inject its click and scroll capture helpers there.
- JShotz observes page fetch/XHR calls only during an **API + Screenshot** recording. Tab viewport
  and Screen/window modes leave site networking untouched.
- Keep the browser tab focused when using the whole-page `Alt+Shift+J` shortcut.
- Treat **API + Screenshot** recordings as sensitive evidence. Request URLs, payloads, and
  responses can contain credentials, personal data, or other information that should not be
  shared outside the intended audience.

---

## 1. Installing the extension

**Chrome / Edge**
1. Unzip `JShotz-3.14.14-chrome-edge.zip`.
2. Go to `chrome://extensions` (or `edge://extensions`).
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the unzipped folder that contains `manifest.json`.
5. If updating, remove or disable the old version first so only one JShotz copy is loaded.

**Firefox**
1. Unzip `JShotz-3.14.14-firefox.zip`.
2. Go to `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on** and select the `manifest.json` inside the unzipped folder.
4. Firefox 128+ is required.

Once loaded, pin the JShotz icon to your toolbar for easy access.

### Sharing with other teams

Distribute only `JShotz-3.14.14-team-release.zip`, which contains both browser packages and
the PDF guides. Shipped JavaScript and CSS are minified without source maps. Tests, build
scripts, dependencies, and the development repository are not included. The readable
development files remain private and unchanged by the build.

Browser extensions must ship executable JavaScript and their HTML/CSS interface; they cannot
be replaced with a source-hidden `.exe` package. Minification is not encryption or protection
against reverse engineering: recipients can still inspect and format the runtime code.
Strong protection for sensitive logic requires a separately designed private backend or
installed native component. This release adds neither a native executable nor new permissions.

### Updating JShotz

After reloading or updating the extension, refresh every tab that was already open before you
record with it. Closing and reopening the target tab is the most reliable option. Chrome keeps
the old page script alive until the tab reloads and may show **Extension context invalidated** in
the extension's error list. Delete that old error card after refreshing the tab; it does not
indicate a problem with a newly opened or refreshed recording page.

---

## 2. The popup

### Mobile Mode for Perfecto

Choose **Mobile Mode (Perfecto visual changes)** in Capture source. The warning has **Continue**
and **Cancel** buttons. Cancel leaves the current mode unchanged. After Continue, you can still
choose another source until you click **Start recording**; once recording starts, the flow is
locked to Mobile Mode until you stop recording, including when you reopen the popup.

Stopping resets the capture source and feature flags to fresh-session defaults and closes the
recording prompts. You can choose another source and start again without reopening the popup.
Completed screenshots remain available for evidence generation, including after an export error.

Start recording on the Perfecto tab. No screen or window sharing is needed: JShotz watches the
Perfecto tab itself from the extension background. Keep the Perfecto tab open, selected, and its
window not minimized while recording. If the tab is hidden, the popup shows a warning, and
capture resumes when the tab is visible again. There is no fallback to another capture mode.

Mobile Mode records only the tab Perfecto is open in. Opening or switching to other tabs or windows
never moves the recording: their pages, screenshots, and API calls are ignored, and the popup asks
you to switch back to the Perfecto tab. If the Perfecto tab is closed, nothing else is recorded.

About every 0.8 s, Mobile Mode samples the device display (the largest canvas, video, or image
on the Perfecto page). It ignores the device status bar (clock, battery), the mouse pointer, and
browser chrome, so device changes do not need DOM, click, scroll, or API events. A screenshot of
the Perfecto tab is saved once the device settles on a screen that differs from the last saved one.
A transition produces one screenshot of where it landed, not one per frame. An unchanged screen
is never captured again. A screen that keeps changing (a video or spinner) is captured once after
5 s, then again only after it settles. Transitions shorter than the sampling interval and hidden
device content cannot be guaranteed.

Phones, tablets (portrait or landscape), Perfecto virtual devices, and desktop VMs are all
supported. The comparison detail follows the size the device is shown at, so a small change is
noticed as reliably on a large tablet or a full HD desktop as on a phone (up to about 1980 pixels
wide; beyond that, very small changes may be missed). Rotating the device produces one
new screenshot. On landscape screens the bottom-right corner (a desktop taskbar clock) is ignored.
The chosen device area is written to the log as `MOBILE_DEVICE_REGION` for troubleshooting.

While the Perfecto page is hidden (minimized, behind another window, or another tab selected),
Perfecto stops streaming the device and shows a placeholder picture. Mobile Mode never saves that
placeholder: it pauses, waits about 3 s after the page is shown again for the stream to resume,
and checks that the Perfecto tab is still in front before it saves each screenshot.

Each screenshot's **Action performed** heading describes what you did on the device since the
previous screenshot, for example *Username entered: "RPS251744904"*, *Password entered:
"Secret1!"*, *Sign in button clicked*, *"Retirement" tapped*, or *Perfecto Home button clicked*.
JShotz reads the text on the device screen locally in the browser (no data leaves your computer)
to find the field or button under your tap. The value entered in each field is shown, including
password, PIN, passcode, OTP, and security-code fields, so use test credentials and handle the
evidence documents accordingly. Text typed on your computer keyboard (including Backspace
corrections and pastes) is shown exactly, and text typed on the device's own on-screen keyboard is
read from the field on the screen. If the device itself shows that value only as dots, its real
value cannot be known and the heading says *entered (hidden on the device)*. When a toast or pop-up message appears at the
bottom of the device screen, it is recorded as *Toast message shown: "…"*. If nothing was clicked
or typed in the Perfecto page, the heading is *Screen changed*. Text recognition depends on how
clearly the device text is shown; when it cannot name a target, the heading says *Screen tapped*.

All existing feature flags and manual screenshot actions are disabled and ignored in Mobile Mode,
except **Mobile API mode**, which appears only while Mobile Mode is active. When it is enabled,
the XHR/fetch calls made by the Perfecto web page in the recorded tab are captured in the
background, as in API mode, and added as the API table under the next Mobile screenshot. The
remote device app's own network traffic is not visible to the browser. Perfecto's own background
polling (usage, active-client, device-task and token refresh calls) is left out, and an identical
call (same request, payload, and response) is listed only once per screenshot. Status codes are
shown in bold black on green for success (200–399) and on bright red for failures. The flag is reset when
the Mobile recording stops. Mobile Mode always saves PNG evidence and supports PDF/Word export,
without full-page stitching, click highlights, or Clean Document copies. Existing non-mobile flag
preferences are not overwritten.
Pause/Continue, screenshot selection, checkpoint saving, and Stop remain available.
Every mobile output document, including checkpoints, interim PDFs, and later regenerated evidence,
is prefixed **MobileTest-**, even when you enter a custom name.

Click the JShotz icon to open the popup. It has five parts:

- **Status line** — shows *Idle*, *Recording · N screenshot(s)*, *Paused · N screenshot(s)*,
  an interrupted-recording backup notice, or an error message.
- **Memory estimate** — while recording, shows estimated memory pressure, screen-buffer use, and
  the adaptive screen-prebuffer limit. JavaScript heap headroom appears when the browser exposes
  it; browser APIs do not reliably expose free physical system RAM.
- **Settings** — capture source and a compact **Feature Flags** list. Expand the list to check or
  clear behavior options. Settings lock once recording starts, except the capture source, which
  can be changed mid-recording.
- **Actions** — Start/Stop, Pause/Continue, Instant screenshot, Capture whole page,
  Capture Screen + DevTools, Save checkpoint, and Resume capture from folder.
- **Screenshots list** — a live list of what's been captured so far in the current session and
  checkboxes that choose the screenshots included in output, plus an optional 50-character note
  for each screenshot.

### Folder access fallback

If a resumed capture folder no longer allows writes, JShotz keeps recording instead of dropping
screenshots. New PNG files are saved in the normal Downloads session folder while the restored and
new frames remain available for final documents. The popup changes its folder button to **Reconnect
capture folder**; select the original folder to write subsequent PNGs and final documents there
again. An empty selected folder is also valid: JShotz reconnects to it and confirms that the
current flow is being captured there.

Open this popup from the browser toolbar after loading JShotz as an extension. Opening
`popup.html` directly from its source folder cannot start a recording because browser extension
APIs are unavailable there.

---

## 3. Capture source (modes)

| Mode | What it captures | Notes |
|---|---|---|
| **Tab viewport only** | The visible area of the recorded tab | Default mode, works everywhere |
| **API + Screenshot** | Same as Tab, plus a table of intercepted `fetch`/XHR calls under each screenshot | Shows request URL, origin/referer, payload, and response; failed calls are highlighted |
| **Screen / window (DevTools + taskbar)** | A shared entire screen or browser window via the browser's own share picker | Automatically buffers settled visual changes, including opened API requests, detail tabs, and panel scrolling |

**Screen / window is always selectable.** A missing DevTools presence signal no longer disables
the option or prevents starting, resuming, or switching a recording. You can share a screen
without DevTools, and it remains in Screen mode until you choose another mode or a DevTools
session that JShotz actually detected closes.

**Opening DevTools automatically is not supported through Chrome's extension API.** The
experimental remote-debugging command is rejected by the extension transport. Open DevTools
with **F12** or **Ctrl+Shift+I** instead; selecting Screen / window opens JShotz's sharing helper,
not Chrome DevTools. Chrome still requires you to choose and confirm the shared source.
If DevTools was already open when JShotz was installed/reloaded, close and reopen it once to
restore the extension's presence signal. The popup reports missing detection without claiming
that DevTools is closed or disabling screen sharing. Chrome-owned pages such as New Tab cannot
accept JShotz's page hooks; use a normal website for Tab/API capture.

**You can switch modes without stopping the recording.** Pick a different option from the
dropdown at any time. Switching *to* Screen/window mode opens a small picker window — click
**Choose what to share** in it and choose an entire screen or browser window. The tab being recorded is
automatically brought to the front first, since the picker needs a real click. Once a healthy
source is confirmed, the helper minimizes so it never appears in the captured evidence.

**Cancelling initial screen selection:** If you start a recording in Screen/window (DevTools) mode
and then close the helper or cancel the browser's share picker, JShotz does not hang and does not
abort. It tells you that it will continue in API mode (a desktop notification and a note under
**Active source** in the popup), switches the capture source to **API + Screenshot**, and starts
recording the browser tab and its API calls with Clean files on. Switch back to Screen/window at
any time to share again.

**Reshare screen:** While recording in Screen/window mode, or whenever DevTools is open, the popup
shows an amber **Reshare screen** button directly below **Clipboard screenshot** and the start/stop
button (it stays visible while a share is pending or screen evidence is paused). In Screen/window
mode it brings the sharing helper back so you can pick a different screen or window; in another mode
with DevTools open it switches to Screen/window, which opens the helper. Screen evidence pauses
until the new share is confirmed. It is not shown in Mobile Mode.

**Popup buttons:** Buttons use an iOS-style rounded-rectangle shape with a two-tone gradient, and
every action has its own colour. **Clipboard screenshot** (burgundy) is the first button, followed
by start/stop (indigo/red), **Continue recording** (teal), **Reshare screen** (yellow), pause
(graphite), **Instant screenshot** (green), **Capture whole page** (blue), **Capture shared
screen** (purple), **Save checkpoint** (orange) and **Generate evidences** (magenta). Unavailable
buttons keep their colour but are dimmed.

While recording, **Active source** below the selector shows the mode actually committed to the
flow, including automatic mode changes. **API + Screenshot** records browser-tab screenshots
and API calls; it does not capture the DevTools screen. Use **Screen / window** for those pixels.
A pending or unhealthy screen share is shown as **Selected source** with screen evidence paused,
not as active screen capture. Declining an automatic DevTools share offer is not a recording error:
Tab or API capture continues, and the declined offer is recorded in diagnostics. A deliberate
mode selection takes precedence over an older pending automatic share offer.

Clicking or focusing this helper does not adopt it as a recording tab or count as closing
DevTools. The original browser tab remains the recording target while you choose a source;
the helper stays visible until a healthy selection is confirmed.

**DevTools switches the mode for you.** If DevTools is open when you open the popup, the capture
source is preselected as **Screen / window (DevTools + taskbar)** unless you pick another mode
yourself. A newly detected DevTools opening also preselects Screen in an idle popup, even if you
previously picked API or Tab. If you open DevTools while recording in Tab or API mode, JShotz first
switches the capture source to **Screen + DevTools** and then opens the share helper: choose Entire
Screen (or the Chrome window). Until you confirm the share it keeps capturing the tab, so no
screenshots are lost. If you close the helper without sharing, JShotz returns to the mode you were
using (Tab or API) and tells you so. If you choose any mode other than Screen while the helper is
waiting, the helper and the in-page share reminder close immediately. The share prompt never
appears while the capture source is API or Tab. It asks once per time DevTools is opened; switch
modes manually at any time. DevTools that was already open when you started a recording in a mode
you chose is left as you chose it, and a DevTools panel that simply reconnects after the browser
restarts the extension in the background is never treated as a new opening.

**Closing DevTools switches back.** If DevTools is closed during a Screen + DevTools recording,
JShotz switches to Tab viewport mode after about two and a half seconds and keeps capturing, so no
screenshots are missed. The brief wait means docking or undocking DevTools does not flip the mode.
A healthy screen share is kept on standby, so reopening DevTools returns to Screen + DevTools
straight away without asking you to share again. If a share was never confirmed, its picker window
is closed. Each screenshot's **JShotz mode:** line in the document shows which mode took it.

If Screen/window mode's share source ends (you click "Stop sharing", or close the shared
window), becomes blank, or the helper closes, JShotz pauses screen evidence. It does **not**
silently replace requested screen evidence with Tab-viewport captures. The popup displays
**Screen evidence is paused**; choose **Reopen screen sharing** and select a fresh healthy
source before taking another screen capture. **Reset recording safely** ends the current recording
without deleting its screenshots, so you can start a new capture or use **Resume capture from
folder** to continue the saved flow.

Do not choose a **Chrome Tab** in the share picker: a tab share cannot show DevTools, so the
helper rejects it. Whenever no healthy share is available — a rejected or cancelled pick, a
stopped/blank share, or an action that was skipped because sharing is paused — JShotz shows a
desktop notification (with a running count of skipped actions), sets the toolbar badge to **!**,
and brings the sharing helper to the front. Click the notification to reopen the helper.

The recorded page also shows a reminder banner (dark blue, white text, headed **JShotz ? Screen
sharing needed**) with two buttons and a **?** to hide it: **Choose screen?** brings the sharing
helper forward. **Capture this window + DevTools** stays in
Screen + DevTools mode and makes the tab you clicked the recording tab and its Chrome window the
share target. The tab, window and DevTools state are passed to the sharing helper. On Chrome and
Edge the helper opens the browser's share picker straight away, centred over that window and on its
**Window** pane, so there is nothing to click in the helper itself. Browser security still requires
you to pick the window and click **Share** once in that picker; no browser lets an extension share
a window silently. On Firefox the helper's own share button is still used. If DevTools is undocked, choose **Entire Screen** instead. Once
shared, the popup shows `Requested share: the Chrome window "<title>"` and what kind of source was
actually picked (a window or the entire screen). Browsers do not tell extensions *which* window
was picked, so check that you chose the named window.

While Screen/window mode is active, JShotz watches the shared pixels because browser security does
not expose the native DevTools DOM to extensions. A screenshot is buffered when an API request opens,
the Headers, Payload, or Response view changes, or scrolling pauses. Buffered frames are processed in
order, so image conversion and file writing do not cause quick DevTools updates to be lost. JShotz
retains up to 100 accepted screen frames during a processing backlog and never evicts an earlier
accepted frame to make room for a later one.

API mode begins collecting newly observed `fetch` and XHR calls while it is selected. It does
not add network details retroactively to screenshots that were captured in another mode.

---

## 4. Settings

The behavior settings are inside the collapsed **Feature Flags** checkable list. Its summary
shows how many flags are selected; expand the list to review or change individual flags.

- **Capture on every button click** — automatically screenshot after clicks on buttons, links,
  checkboxes, and similar controls. Link destinations wait for their rendered page state before
  JShotz takes the screenshot. Its title and URL are read from that rendered page, and stale
  browser events are skipped rather than being attached to a later screen.
- **Capture every 60% of a screen scrolled, and at the end** — automatically screenshot as you
  scroll, roughly every 60% of a screenful (so consecutive shots overlap), plus one at the very
  bottom of the page.
- **Capture field edits** — on by default. Takes a screenshot after each field you edit, with the
  field marked, as soon as you leave it (click, Tab, Enter) or scroll. Fields filled by autofill,
  paste, a script or a custom component are recorded too, each as its own step. Untick it to record
  clicks, scrolls and page changes only. A cookie banner left open does not stop edits, scrolls or
  selections elsewhere on the page from being recorded.
- **Whole-page shots for manual captures** — see [Section 6](#6-full-page-whole-page-capture).
- **Save individual PNG files** — save each screenshot as its own PNG in the session folder.
- **Preselect PDF in output dialogs** — starts each output dialog with PDF selected; you can
  choose PDF, Word, or both for every export.
- **Clean Document** — also writes a second set of documents made only of tab-viewport screenshots,
  with no API tables and no shared-screen frames, named with a `Clean_` prefix and otherwise the same
  name as the regular documents (for example `Clean_review.pdf`). It switches on automatically when
  **API + Screenshot** or **Screen / window (DevTools)** becomes the capture source, stays on when you
  change source, and turns off when you stop the recording. The clean copy starts from the first
  screenshot of the flow. In Screen mode JShotz grabs the tab's own viewport beside each shared-screen
  frame, so a Screen step that could not get one is left out of the clean copy. If you untick
  Clean Document yourself, it stays off until you stop the recording and no clean copy is written.
  While it is on, saved PNG files carry a prefix: `Common_` for a screenshot used in both documents,
  `DetailedAPI_` (with the API table) or `DetailedDT_` (the shared DevTools screen) for the
  regular document, each with a `Clean_` twin (the tab viewport only) for the clean document.
  `flow-actions.json`, saved beside `flow-manifest.json`, lists every step in order with its action
  and which file goes in which document; resuming a folder uses it to pair each Detailed
  screenshot with its Clean twin. Each step also carries an `actionId` (the order in which the
  action reached the recorder) so its action, screenshot number and file name stay tied together.
  At stop and when you generate evidence, JShotz checks that every step has exactly one matching
  screenshot and writes the result to `flow-manifest.json` (`ledger`); steps whose picture was taken
  more than 1.5 seconds after the action are listed there as late. Every page's "Action performed"
  line in the PDF/Word output ends with how far the screenshot was taken from the action, for example
  `(screenshot taken 0.4 s after the action)`; a larger number means the page may have moved on.

A click that opens a dialog is recorded as its own step, followed by the dialog it opened. A click
inside a dialog (Done, Close, Confirm) is recorded as the dialog looked at the click, with the control
marked; JShotz takes the picture when the mouse button goes down, so a dialog that closes on click is
still shown. If the same dialog stays open and its content changes, that result is added as a
following step. A field edit is recorded as soon as you leave the field or scroll, so the marker is
always on the field that was edited; if the field is no longer on screen, no marker is drawn. If the
page moves between the action and the picture (for example a message appears above a button), the
marker follows the element to its new position. A page you used while it was still loading is kept
even if the next page loads right after your click. If a step's own picture could not be taken before
the page was replaced, its "Action performed" line says it shows the page that loaded after the
action, and no marker is drawn.

During a recording, the behavior checkboxes are locked so the session stays consistent. The
**Capture source** menu remains available, allowing you to switch modes without ending the
session.

---

## 5. Starting, capturing, and stopping

1. Open the tab you want to record, then click **Start recording** in the popup. JShotz displays a
  timestamped folder suggestion such as `JShotz_2026-09-24_14-30-00-000`. Keep it or enter your own
  evidence-folder name, then confirm **Start recording**. If JShotz has used that folder name before,
  select **Reuse existing folder**, **Create a new folder with timestamp appended**, or **Provide a
  new unique folder name**. JShotz checks its own folder registry silently without opening the
  browser's Downloads notification.
2. Use the page normally. Screenshots are taken automatically per your settings, and you can
   also trigger one manually at any time (see below).
  JShotz retains the time each action occurred even when it waits for the page to render. The
  screenshot list, PDF/Word output, and session manifest keep steps in action order, with one
  settled frame for each normal automatic action.
3. When a page you're recording opens a **new tab** (e.g. a sign-in redirect), JShotz follows
   it automatically — that tab is brought to the front and becomes part of the recording.
   Switching back to the original tab (or to any other tab that flow has opened) resumes
  capturing from wherever you actually are. This also covers external or `target="_blank"`
  links whose browser tab does not expose an opener relationship.
4. To temporarily suspend screenshots without ending the session, click **Pause recording**.
  The button changes to **Continue recording**. While paused, JShotz keeps the screenshot list,
  output selections, capture numbering, session folder, and tracked tabs or child windows. Click
  **Continue recording** to add subsequent screenshots to that same session.
  If the browser restarts or crashes during a recording, JShotz ends that session safely rather
  than attaching it to an arbitrary open tab. The popup reports the interruption, retains the
  stored screenshots, and offers **Generate evidences**. Click **Continue recording** to resume the
  same session in its original folder (see **Continuing after a browser crash** below), or start a
  new recording for a new flow.
  After a normal stop into Downloads, **Continue recording** likewise resumes the finished session
  in its own `Downloads/Jshotz/<session>` folder with the next screenshot number, without asking
  you to choose a folder.
5. When you're done, click **Stop recording**. Use the **Screenshots** list to clear any frames
  you do not want in output. **Select all** starts checked and automatically clears when any
  individual screenshot is unchecked. This choice remains for the current recording if the popup
  closes and is reopened. You'll then be asked whether to keep the files:
   - **Yes, keep** — prompts for a custom file name and PDF, Word, or both. It then saves all PNGs,
     the manifest, and selected documents. Each document contains only the checked screenshots.
     Choose **Save and stop (Ctrl+S)** to finish without opening the file location and receive a
     saved-file toast, or **Save, stop, and open file location (Ctrl+Alt+S)** to reveal the
    browser-download folder after final output completes. While accepted captures are still being
    processed, the popup displays **The document is being created. Please wait...**. JShotz drains
    queued captures into the final list before creating documents.
   - **Stop without document** — keeps the captured PNGs, session manifest, and current interim
     PDF, but ends the recording without creating a final document.
   - **No, delete all** — asks you to confirm, then removes everything from that session, including
     its interim PDF.
   - **Cancel – continue recording** (or **Esc**) — closes the prompt without stopping. The
     recording, captured screenshots, and interim PDF are untouched, and you can keep capturing.

   **Deleting unwanted screenshots.** At any time during a recording, or after a recording stops
   while **Generate evidences** is available, check the screenshots you want to remove and click
   **Delete** (left of **Select all**; it is enabled only while at least one screenshot is checked).
   After you confirm, JShotz removes the image files, the stored frames used for PDF/Word, and the
   entries in `flow-manifest.json` together, then rebuilds the interim PDF, so a heading can never
   end up over the wrong screen. The screenshots that remain are checked again so you can save straight away. Numbers are not reused: if you delete screenshot 4, the next
   capture is still 5 or higher. Documents already saved earlier are not changed; generate them
   again. Screenshots saved to Downloads after a recording stopped are removed by overwriting and
   deleting the file; if Chrome blocks that, JShotz tells you which file to delete manually.

After a keep-files stop, the completed screenshot list stays available in the popup. Click **Generate
evidences** to choose a custom base name, select PDF, Word, or both, and create another document from
the checked screenshots. JShotz writes evidence documents into the same selected folder or Downloads
session directory used by that recording. If an output document with the requested name already exists,
JShotz appends the creation timestamp to make a new version instead of replacing it. Evidence remains
available until you start a new recording.

### Manual capture options

| Action | How | Notes |
|---|---|---|
| Instant screenshot | Press **Alt+Shift+K**, or click **Instant screenshot** | Captures one visible browser frame immediately |
| Whole-page capture | Press **Alt+Shift+J** while the page has focus, or click **Capture whole page** | Captures the whole page when direct capture is available; otherwise saves one visible frame |
| Capture shared screen | When screen sharing is live, click **Capture shared screen**, or press **Alt+Shift+D** | Captures the shared screen whether or not DevTools is open. The retained helper is temporarily activated and returned to standby if normal flow capture is in Tab or API mode |
| Clipboard screenshot | Copy a screenshot from another application, then click **Clipboard screenshot** | Inserts the image at the current point in the flow with the heading **Relevant Screenshots from Clipboard** |

Manual captures are available only while recording is active and not paused. **Clipboard screenshot**
and the floating **Paste screenshot** and **Capture screen** buttons are the exception: they work in
every capture mode, including Mobile Mode, and while automatic recording is paused, so you can keep
adding manual screenshots.

For example, use Windows **Win+Shift+S** to copy a screenshot, return to the recording tab,
open JShotz, and click **Clipboard screenshot**. Allow clipboard access if prompted. The image
uses the same session folder and numbering as browser captures and is included in checkpoints
and final PDF/Word evidence unless you deselect it. Recording continues without stopping or
changing the capture source. Individual PNGs follow **Save individual PNG files**.
An empty clipboard, denied permission, or unreadable image displays an error without ending the
flow. JShotz reads the clipboard only when you click this button; it does not monitor it.

**Floating Paste screenshot button:** In every capture mode, including Mobile Mode, and also while
recording is paused, each recorded page shows a burgundy **?? Paste screenshot** tab docked to the
middle of its right edge, with a teal **?? Capture screen** tab directly below it. Click it to add
the clipboard image to the flow without opening the popup; a short message confirms or explains
the result. The browser may ask once to allow clipboard access for the site. Clicks on this button
are never recorded as flow actions, and the button is hidden while JShotz photographs the tab or
takes a whole-page capture. In Screen/window mode the shared screen shows everything on screen, so
the button can appear in screen-mode screenshots.

**Floating Capture screen (camera) button:** Click **?? Capture screen** to add what is visible right
now to the flow, with the heading **Manual screenshot (Camera)**. JShotz hides its own floating
buttons and banner for the shot. In Screen/window mode with a healthy share the shared screen is
captured (so DevTools is included); in every other mode, and if the shared frame is unavailable,
the visible browser tab is captured. Like the paste button, it works in Mobile Mode and while
automatic capture is paused, and clicks on it are never recorded as flow actions.
In Mobile Mode the button is hidden from device-screen frames and taps on it are never recorded
as device actions.
Chrome and Edge builds also ask for the screen-capture (`desktopCapture`) permission, used to open
the share picker directly; updating an installed extension may ask you to approve it.
Updating an installed extension may require approving the new clipboard-read permission.

### Saving while continuing

Use **Save checkpoint (Shift+Ctrl+S)** to open a checkpoint save dialog without stopping the active
recording. Enter a custom base name and select PDF, Word, or both. The screenshot list, numbering,
output selection, and current session folder remain unchanged. A toast confirms whether the
checkpoint save succeeded or failed.

Use **Save and stop (Ctrl+S)** to open the final save dialog. Once its selected documents are saved,
JShotz ends the recording using the same keep-files behavior as **Stop recording**. A toast confirms
the saved file name without opening its location.

Use **Save, stop, and open file location (Ctrl+Alt+S)** to open the same final save dialog. Once its
selected documents are saved, JShotz ends the recording and opens the browser-download location.
For a directly selected capture folder, browser security does not expose the folder's native path;
JShotz opens Downloads instead.

The recorded JPEG frames are retained for output, regardless of the initial PDF preference, so a
later dialog can create PDF, Word, or both. After a keep-files stop, **Generate evidences** uses those
retained frames and the current checked screenshots to create additional documents.

### Automatic interim backup

After screenshot 5 and every five screenshots after that, JShotz updates one
`JShotz-interim.pdf`. It overwrites the existing file in the selected capture folder or the
session's Downloads folder, so repeated backups do not create a growing set of files. The latest
interim PDF remains available if the browser crashes, closes accidentally, or the recording stops
without a document. A successful final PDF/Word save, or a successful post-stop **Generate
evidences** save, removes the interim PDF.

The interim PDF is built entirely in the background (an invisible extension document) and saved
directly, so no tab or window opens and the browser never switches windows mid-recording. This
applies to every capture mode, including Mobile Mode, and to incognito windows. If the background
document cannot build it, the extension's service worker builds the PDF itself and saves it
directly, so a **Writing PDF** tab never opens for the interim backup.

**Clean files:** API and Screen/window modes always produce the Clean files unless you uncheck
**Clean Document** yourself. This holds however often the mode changes between API and
Screen/DevTools during a recording, including the automatic DevTools switches.

### Manifest backup from the first moment

`flow-manifest.json` is created the moment a recording (or **Resume capture from folder**) starts
and refreshed after each screenshot when saving to a capture folder. When saving to Downloads it is
refreshed with each interim PDF backup, or every 30 seconds at most, so it does not add a download
per screenshot (one file, overwritten in place). It holds the capture list, time zone, capture mode, and the
`debugLog`, so a browser crash no longer loses the diagnostic trail or the screenshot list. Stop
writes a final copy over it.

### Persistent session diagnostics

JShotz retains a separate diagnostic archive for the **latest 20 sessions** in extension-local
IndexedDB (with extension-storage fallback). New recordings do not erase prior session logs, and
continuing after a browser restart appends to the same session's timeline. Retention only removes
old diagnostic archives, not screenshots or previously exported files. Clearing extension data or
uninstalling the extension removes the internal archive.

The archive records recorder actions and results, capture attempts and numbering, mode changes,
file saves, recovery decisions, and failures. It also records uncaught page errors,
unhandled promise rejections, resource failures, network
request outcomes, navigation failures, and tab/window/debugger lifecycle events. Browser logging
is limited to recorded tabs and stops when recording ends. The session metadata includes the
browser version information, extension version, capture destination, and time zone.

JShotz does not replace the page's `console.warn` or `console.error`: forwarding those calls
made third-party website messages appear to originate from the extension. Console-only messages
remain in the website's DevTools console and are not included in JShotz's archive. Uncaught errors,
rejections and resource/network failures continue to be archived with their original source.
Website errors such as missing libraries or invalid analytics-domain configuration still need
to be fixed in that website; JShotz does not suppress them.

After updating, reload JShotz and refresh previously opened capture pages between recordings:
those pages can retain scripts injected by an earlier version. Historical entries in Chrome's
extension error list may need to be cleared once; they are not evidence of a new failure.

Crash-correlation diagnostics also record clipboard-read stages and failures, image-worker
preparation/processing, image dimensions and encoded sizes, and elapsed processing times.
Downloads record the request before the browser API is called, the accepted download ID,
completion/interruption, and browser-exposed security (`danger`), pause, existence and size changes.
This includes PNG/manifest downloads and PDF/Word exports. Later security-status changes can be
logged even after a capture completes or the extension worker restarts. Only JShotz downloads are
included; image bytes, clipboard text, data/Blob URLs and unrelated downloads are not logged.
Frequent byte-progress events are excluded.

Before processing images or requesting downloads, JShotz saves a last-operation checkpoint in
extension storage. It includes the worker start time, phase, capture queue count, available
JavaScript/screen-buffer memory estimates, and up to 50 in-flight operations (with an omitted count
if more exist). The next worker preserves the previous checkpoint in the session timeline before
overwriting it. The JSON export includes `lastOperationCheckpoint`; an in-flight entry means the
operation had not reported completion at that checkpoint, not proof that it caused a crash.
These estimates do **not** measure native Chrome process memory.

Click **Export diagnostic logs** to download a JSON report for all retained sessions under
`Downloads/Jshotz/diagnostics/`. The manifest still includes the latest 2,000 debug lines; the
separate archive keeps earlier lines too. A storage failure is shown in the popup and included
as a warning in the exported report rather than silently claiming a complete log.

Console messages are limited in length; objects are not serialized. Query parameter values,
Bearer tokens, and common password/token/header assignments receive best-effort redaction.
**Messages can still contain application data: review the report before sharing it.** No request
or response bodies or headers are added to diagnostic logs. Bursts above 100 page diagnostic
events per second are suppressed with an explicit log marker to protect recording responsiveness.
The extension cannot access browser-process logs, crash dumps, DevTools history from before
recording, or events that never reach it before a crash. These may require a separate browser
crash report or browser-managed diagnostic export.
For a native Chrome failure (such as an invalid Windows handle), compare the checkpoint/download
IDs and timestamps with the browser crash time and matching local crash dump. Extension logs help
correlate the last activity, but cannot identify which native component invalidated a handle.

### Resume capture from folder

Use this action when a browser or extension crash leaves a prior set of screenshots but the active
recording cannot be recovered automatically:

1. Open the page where the flow should continue.
2. In the idle popup, click **Resume capture from folder**.
3. Choose the exact earlier screenshot folder in the native folder dialog and grant read/write
  access.
4. Click **Start recording**.

JShotz reloads the **Screenshots** list from that folder and captures the current page with the next
sequence number. The earlier and new screenshots are selected for checkpoint and final **Stop
recording** output. New PNGs, PDF/Word documents, and `flow-manifest.json` are written directly
into the selected folder, and JShotz does not open a browser tab for this action.

If the selected folder has no previous PNG or JPEG screenshots, Start recording starts a new recording
in that folder instead. It displays: **No previous screenshots found in selected folder, JShotz is
still capturing the current flows to the selected folder.** Without selecting a resume folder, Start
recording always creates a fresh session and Downloads folder after a stop or browser restart.

**Which folder is attached?** The popup always shows a **Capture folder:** line: the folder being
recorded to, the folder remembered from an earlier session, or **None** when no destination applies.
Downloads recordings show `Downloads/Jshotz/<custom-session-name>` on this line immediately after
starting, while paused, and when reopening the popup. Finished Downloads evidence retains its saved
destination. If a selected folder needs permission again, the hint names the temporary Downloads
destination until you reconnect. JShotz remembers the last
folder you chose, so after a crash **Continue recording** reopens exactly that folder and the line
tells you which one it is. **Choose a different folder** (or **Resume capture from folder** when
none is attached) is always available when you are not recording. **Detach folder** forgets the
remembered folder so nothing is reattached; it is hidden while a finished recording still needs
its folder for **Generate evidences**. Starting a fresh Downloads recording also forgets any
remembered folder from an earlier flow, so an old folder is never reattached by surprise.

This workflow needs Chrome or Edge's native File System Access API. Firefox can record normally,
but cannot resume into an arbitrary existing folder.

After a browser restart, the active recording has already ended safely. **Reconnect capture folder**
is for an active recording whose folder permission changes while the browser remains open.

**Continuing after a browser crash.** When a recording starts or resumes, JShotz stores its
destination (the selected folder name, or the `Downloads/Jshotz/<session>` path) in browser
storage. After a crash and window restore, the **Capture folder:** line shows that original
destination and **Continue recording** resumes the same session there, starting at the next
screenshot number:

- **Downloads recordings** continue in the same `Downloads/Jshotz/<session>` folder. No folder
  picker opens.
- **Selected-folder recordings** reopen the remembered folder when it is still the original one.
  If the browser asks again, choose the same folder. JShotz refuses any other folder, so the flow
  is never split across folders.

Old and new screenshots then go into the same manifest, checkpoints, and final evidence documents.

### Modal capture behavior

JShotz takes one screenshot when a modal opens. A fixed modal suppresses page scrolling captures
behind it. Only a large modal with a genuinely scrollable body produces a `modal-scrolled` capture
after substantial movement. Buttons, input edits, and committed dropdown selections inside a modal
each create one settled screenshot. For a modal with no scrollbar, JShotz exports a compact image
of the modal rather than duplicating the entire page. Cookie-consent banners and similar wide
in-page consent overlays remain in the full viewport image, so the affected page and its banner
appear together as one screenshot.

---

## 6. Full-page (whole-page) capture

When **"Whole-page shots for manual captures"** is enabled, the following explicit page controls
capture the *entire* scrollable page instead of just the visible area when direct capture is available:

- **Alt+Shift+J**
- **Capture whole page**

Automatic captures (clicks, scrolling, field edits, and navigation) always remain one ordinary
viewport shot, including narrow responsive layouts and DevTools Device Mode.

**How it works, and what to expect:**
- For a page whose content naturally extends below the viewport, Chromium rasterizes the document
  beyond its existing viewport. JShotz does not enlarge or reflow the page to render the shot.
- Long captures are split into sequential, bounded **part N of M** screenshots at one shared
  scale. Adjacent parts preserve the full page without a giant image and are exported as consecutive
  PDF pages.
- A progress bar appears in the popup and on the page while the capture runs. It is hidden before
  each screenshot and removed when capture completes.
- If direct capture is unavailable, including in Firefox, DevTools Device Mode, a page already
  attached to DevTools, or an app-shell page with an inner scroller, JShotz captures the current
  visible viewport once. It never scrolls the document or an inner pane to construct the image.
- Stopping a recording cancels an in-progress whole-page capture promptly. Its unfinished frame is
  discarded and cannot be added after the session stops.
- Chrome may show a **"started debugging this browser"** banner for an ordinary-document capture.
  This is a hard Chrome platform notice with no way to hide it; it disappears immediately after
  the shot.

---

## 7. Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Alt+Shift+J` | Whole-page capture (page must have focus) |
| `Alt+Shift+K` | Instant screenshot of the current browser view |
| `Alt+Shift+D` | Capture the retained shared-screen source; DevTools is included if visible |
| `Shift+Ctrl+S` | Open a named checkpoint save dialog and continue recording after saving |
| `Ctrl+S` | Open the final save dialog, save the chosen output, and stop recording without opening the file location |
| `Ctrl+Alt+S` | Open the final save dialog, save the chosen output, stop recording, and open its browser-download location |

The extension-command shortcuts can be assigned at `chrome://extensions/shortcuts` (or the
Firefox equivalent). The Shift+Ctrl+S, Ctrl+S, and Ctrl+Alt+S flow controls are page shortcuts
while a recording is active.

---

## 8. Output selection, notes, and saved files

Every capture starts selected for document output. Clear the checkbox beside an unwanted screenshot,
or use **Select all** to restore the full set. For large sessions, the popup initially shows the
50 newest screenshots; use **Show older screenshots** to reveal earlier ones. The current
selection is preserved while the session is active, even when the popup closes.

The same selection controls **Save checkpoint**, **Save and stop**, **Save, stop, and open file
location**, **Generate evidences**, and final output created through **Stop recording**. Every output
dialog accepts a custom base name and lets you choose PDF, Word, or both:

- **Evidence folder** is greyed out and read-only; it identifies the existing destination and
  cannot be renamed from the save dialog.
- **File name** is editable and prefilled with `<evidence-folder>_<date-time>`. Keep this default
  or enter a custom base name. PDF and Word use the same base with `.pdf` and `.docx` extensions;
  adding either extension yourself is optional. Characters unsafe in filenames are normalized.
- If either requested format already exists, JShotz adds the same timestamp suffix to both names
  rather than replacing an earlier document or giving the two formats different base names.
- With **Save individual PNG files** enabled, JShotz saves each captured screenshot separately.
- **Stop without document** always retains the captured files and session manifest but skips
  PDF and Word creation for that stop operation.
- The **Preselect PDF in output dialogs** preference changes only the initial dialog choice;
  output frames are retained so Word remains available later.
- **Save, stop, and open file location (Ctrl+Alt+S)** reveals the final browser-download output.
  A directly selected capture folder has no native path available to a browser extension, so JShotz
  opens Downloads instead.
- **Generate evidences** is available after a keep-files stop. It uses the same output folder as that
  stopped recording and appends a timestamp when the requested evidence filename already exists.

When resuming a selected folder, JShotz keeps PNG and document output available so the older and new
screenshots stay together in that folder.

### Microsoft Purview Internal sensitivity label

JShotz does **not** currently apply your organization's Microsoft Purview **Internal** sensitivity
label to either PDF or Word evidence. Existing Word properties containing `Internal` are ordinary
document metadata, not a Purview label or protection policy. Save dialogs explicitly report this
limitation. Apply the genuine label with an approved organizational labeling tool before sharing.

If Word shows **Add sensitivity label** or **Select label**, the document is still unlabeled under
your organization's policy. Select **Internal**, click **Apply**, and save the document. Merely
displaying Internal in the dropdown or in ordinary document properties does not apply the label.
The separately generated PDF must also be labeled with an approved PDF/Purview tool; labeling the
Word file does not label JShotz's independent PDF output.

Automatic labeling requires IT to:

1. Publish the appropriate **Internal** label to the recording users and confirm its PDF/Word
   support, licensing, and any required encryption or content markings.
2. Provide an approved local labeling integration, for example a native helper using the
   Microsoft Information Protection (MIP) File SDK, with the necessary Microsoft Entra app
   registration, API permissions/consent, and organizational sign-in.
3. Configure the tenant-specific label ID, apply and commit it to both generated files, then
   read back and verify the actual label and required protection before reporting success.
   This must cover every export, including interim documents, Save flow checkpoints, final saves,
   and regenerated evidence; replacing a file with fresh output must not silently drop its label.

The browser extension alone cannot run that native SDK or obtain tenant policy from a display
name. No tenant IDs, credentials, or labeling integration are configured in this release.
IT references: [MIP SDK setup and configuration](https://learn.microsoft.com/en-us/information-protection/develop/setup-configure-mip)
and [Set and get file sensitivity labels](https://learn.microsoft.com/en-us/information-protection/develop/quick-file-set-get-label-csharp).

Under each step's heading, the PDF and Word document show a shaded block with three bold-labelled rows:
**URL:**, **Time of action:** (the time only), and **JShotz mode:** (Tab, API, or Screen / window). The
action and mode are no longer repeated on the time line.

The generated PDF and Word document highlight each step's **Action performed** line with a yellow
background and bold black text. Clicks, selections, toggles, and field edits also mark the control
that was used with a translucent light-yellow box on the screenshot. In Screen / window mode the box
is placed from the browser's window geometry, so it is omitted when DevTools is docked at the bottom
and the page position cannot be determined reliably.

The generated PDF and Word document use the page title as the heading for each captured step. Add
an optional note of up to 50 characters under a screenshot; it appears after that heading as
`[note]` in both document formats. The action time appears immediately above the image and
**Captured by Jobin's Screenshots** appears in the document footer; neither is overlaid on the
captured page. API tables appear only on screenshots captured in **API + Screenshot** mode.

---

## 9. Troubleshooting

- After installing, reloading, or updating JShotz, refresh any target tab that was already open.
  This removes old injected page scripts and avoids an **Extension context invalidated** error.
- If the popup says JShotz is unavailable, reload the extension in the browser's extension page,
  then close and reopen the popup.
- If the Screen/window share picker is cancelled, or the shared source closes or becomes blank,
  screen evidence pauses and the popup offers **Reopen screen sharing**. Make a fresh healthy
  selection; JShotz never silently substitutes Tab viewport pixels for requested screen evidence.
  The session manifest retains screen-health diagnostics and matching `debugLog` entries for
  troubleshooting.
- **Failed to capture tab: image readback failed** is Chrome failing to read the window (it is covered,
  minimized, or the graphics process is busy). JShotz retries for about three seconds, then takes the
  screenshot through the browser debugger instead, so the step is normally still saved. If it still
  cannot, the popup says a screenshot was skipped; keep the Chrome window visible and repeat the step.
- If Chrome itself crashes during long recordings, especially on a managed computer with security
  agents, attach a capture folder (**Resume capture from folder** or the folder prompt). JShotz then
  writes files directly to that folder instead of making one browser download per screenshot, which
  avoids the browser's download and antivirus scanning path.
- During a whole-page capture, wait for the progress bar to complete before capturing again.
  **Capture whole page** is temporarily disabled while that work is in progress.
- If a page does not record clicks or scrolling, confirm that it is an ordinary website rather
  than a browser-protected page, then refresh the tab and start a new recording.
- If JShotz says **Capture skipped: JShotz needs access to the current page**, Chrome has revoked
  its temporary tab access, commonly after a cross-site redirect. Open the JShotz popup in the
  current tab, then continue recording. For automatic capture across websites, open JShotz's
  extension details and set **Site access** to **On all sites**. The skipped-capture detail stays
  in the final manifest's `debugLog`; it does not create a separate download.

---

## 8. Where your files go

Each recording creates a folder in your browser's default download location:

```
Downloads/
  Jshotz/
    JShotz_<timestamp>/         (or the session folder name you entered)
      001_<timestamp>_<label>.png
      002_<timestamp>_<label>.png
      ...
      JShotz-interim.pdf        (updated after every fifth screenshot until final save)
      flow-manifest.json        (created at start, refreshed after each capture; list of every capture plus debugLog)
      <custom-name>.pdf         (when PDF is selected)
      <custom-name>.docx        (when Word is selected)
      <custom-name>_checkpoint.pdf / .docx   (for checkpoint saves)
      <custom-name>_<timestamp>.pdf / .docx  (when a same-named evidence document already exists)
```

    Pausing does not create another folder. When you click **Continue recording**, new screenshots
    keep the next number and are written beside the screenshots already shown in the list.

  When you use **Resume capture from folder** and then click **Start recording**, the selected existing
  folder becomes the working folder. JShotz writes the new PNGs, checkpoint and final PDF/Word
  documents, post-stop evidence documents, interim PDF, and updated `flow-manifest.json` there
  instead of creating a new Downloads session folder.

---

## 9. The debug log

JShotz keeps the newest 1,000 diagnostic lines in background extension storage while recording.
This prevents a separate diagnostic-file download or save prompt from interrupting pause,
continue, capture, mode-switch, checkpoint-export, or error handling. When you keep a session,
the same entries are included as `debugLog` in `flow-manifest.json` beside the screenshots.

The log lists capture triggers, mode, success/failure, timing, mode switches, recovery events,
and errors. If you ever need help diagnosing an issue, share the relevant `debugLog` lines from
the final manifest.

If you choose "delete all," no diagnostic file is downloaded. The in-progress log remains in
extension storage until you start a new recording.

---

## 10. Known limitations

- The "started debugging this browser" banner during whole-page captures cannot be hidden —
  this is a Chrome security notice, not a bug.
- When DevTools is open on the recorded tab, a manual whole-page request saves one visible frame
  rather than scrolling the page to assemble a long capture.
- Multi-tab and child-window following remains active while a session is paused and when the
  background service worker restarts.
- A horizontally-scrolling element on a page (e.g. a carousel) is captured exactly as it
  appears at the time — whole-page capture only extends vertically.
- Reloading or updating JShotz requires refreshing any already-open recording tabs before use.
- Resume capture from folder requires Chrome or Edge; Firefox does not provide writable native
  folder handles to extensions.

---

## 11. Getting help

If something isn't working as expected:
1. Note the approximate time and what you were doing (which button, which page).
2. Open `flow-manifest.json` from that session's folder and find the matching `debugLog` lines.
3. Share the page URL (or a general description if it's private), the log excerpt, and — if
   relevant, the screenshot in question.
