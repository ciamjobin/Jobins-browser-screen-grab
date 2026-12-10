# JShotz Quick Guide

**Version 3.14.13**

JShotz records your browsing as a series of screenshots and turns them into a PDF or Word document - handy for
documenting a process, a support case, or a step-by-step walkthrough.

---

## Getting started

For other teams, share only the team-release ZIP. Its browser packages contain minified
JavaScript and CSS, runtime assets, and no source maps, tests, or build tools. Keep the
development repository private. These are browser extensions, not Windows executables;
minification reduces readability but does not prevent inspection or reverse engineering.

1. Load JShotz as a browser extension, then click the JShotz icon in your toolbar. Do not open
   `popup.html` directly from its folder; it needs the browser extension runtime to record.
2. Choose a **Capture source**:
   - **Tab viewport only** — screenshots of the page you're on.
   - **API + Screenshot** — same, plus a table of the page's network calls under each shot. JShotz
     observes page network calls only while this source is selected.
    - **Screen / window** — share your entire screen or a browser window (the only option that
       can show DevTools or other apps). Visible DevTools changes are buffered immediately and
       processed in order after you open an API request, switch detail tabs, or pause scrolling.
3. Click **Start recording**. JShotz suggests a timestamped evidence folder name. Keep it or enter
   your own name, then click **Start recording** in the folder prompt. New sessions are stored under
   `Downloads/Jshotz/<folder name>/`. If that name was used before, choose **Reuse existing folder**,
   **Create a new folder with timestamp appended**, or **Provide a new unique folder name**. This
   check is silent and does not open the browser's Downloads notification.
4. Use the page normally — screenshots are taken automatically as you click and scroll. Each
   normal action produces one settled screenshot of the currently visible page area. JShotz keeps
   the resulting documents in the order you acted, even when a screen waits to render; each
   frame's title and URL come from the page being captured.
5. To take a break without ending the session, click **Pause recording**. It becomes
   **Continue recording**; continuing keeps the same screenshots, numbering, and session folder.
6. Need a checkpoint without stopping? Click **Save checkpoint (Shift+Ctrl+S)**. Enter a file name,
   choose PDF, Word, or both, and JShotz keeps the current recording active. A toast confirms
   whether the save succeeded or failed.
7. Need a final save without opening the file location? Press **Ctrl+S** or click **Stop recording**,
   then choose **Yes, keep** and **Save and stop (Ctrl+S)**. It saves the selected documents, ends
   the recording, and shows a saved-file toast.
8. Choose **Save, stop, and open file location (Ctrl+Alt+S)** to save the selected documents, end
   the recording, and reveal the browser-download location.
9. When you are done with the final flow, clear unwanted frames in the **Screenshots** list, then
   click **Stop recording**. The confirmation appears directly under that button: choose **Yes,
   keep** to choose a custom name and PDF, Word, or both, then select **Save and stop (Ctrl+S)** or
   **Save, stop, and open file location (Ctrl+Alt+S)**. Choose **Stop without document** to keep the
   captured files and manifest without a document, or **No, delete all** to discard the session and
   its interim backup. Clicked **Stop recording** by mistake? Choose **Cancel – continue recording**
   (or press **Esc**) to close the prompt and keep capturing.
10. After keeping a stopped session, use **Generate evidences** to create another PDF, Word document,
    or both from the checked screenshots. Enter a name, choose the formats, and JShotz writes them to
    the same selected folder or Downloads session folder. If an output document already has that name,
    JShotz appends its creation timestamp instead of replacing it.

You can change the capture source at any time without stopping the recording.

**Screen / window stays enabled even without a DevTools presence signal.** Select it to open
the share helper when starting, resuming, or switching modes. Open Chrome DevTools yourself with
**F12** or **Ctrl+Shift+I**; Chrome's extension API does not permit JShotz to open it automatically.
If DevTools was already open when JShotz was reloaded, close and reopen it once for detection.
Opening DevTools during Tab or API recording offers screen sharing and switches after a healthy
share is confirmed. A new DevTools opening also preselects Screen while idle.

**Active source** shows the mode actually running. **API + Screenshot** means browser-tab
screenshots plus API calls, not DevTools pixels. Pending screen sharing shows **Selected source**
and pauses screen evidence until a healthy share is confirmed. Declining an automatic DevTools
share offer does not interrupt Tab/API capture or show a recording error; your explicit mode
choice takes precedence over an older offer.

Click **Choose what to share** in the screen helper. Focusing/clicking the helper keeps the
original browser tab as the recording target and does not close the pending selection window.
After a healthy Screen / window selection, JShotz minimizes its sharing helper so it does not
appear in your evidence. Closing the helper or cancelling the share picker during startup clears
**Starting a new recording** and unlocks the controls. Retry with **Start new recording**, or
select Tab/API before starting again. Screen recording starts only after your selection succeeds.
If the shared source becomes blank, ends, or the helper closes, screen
evidence pauses instead of silently substituting Tab viewport pixels. The popup shows **Screen
evidence is paused**: choose **Reopen screen sharing** and make a fresh healthy selection before
capturing more screen evidence. **Reset recording safely** keeps the screenshots already captured;
you can then start a new capture or use **Resume capture from folder** to continue a folder-backed
flow. `flow-manifest.json` is created when the recording starts and refreshed regularly (after every
screenshot in a capture folder; with each interim backup when saving to Downloads),
so a crash keeps the screenshot list and the debug log. The final copy keeps bounded screen-health
diagnostics and matching debug-log entries to help investigate a future failure.

**Export diagnostic logs** downloads a JSON report under `Downloads/Jshotz/diagnostics/`.
JShotz keeps separate logs for the latest **20 sessions**, including earlier recordings and
continued sessions after a crash. They cover recorder activity, saves/recovery/failures, recorded-page
uncaught exceptions/rejections/resource failures, and browser network/navigation/tab lifecycle events.
They also record clipboard/image-processing phases, sizes/timings, and JShotz download
completion/interruption and browser-exposed security-status changes. A persistent last-operation
checkpoint and previous-worker timeline help identify work in progress at a crash. Image contents,
clipboard text and data/Blob URLs are not logged; frequent download progress events are excluded.
Storage failures appear as a popup warning. Messages are bounded and common secrets are redacted
on a best-effort basis, but logs may still contain application data: review before sharing.
Console-only warnings/errors remain in the website's DevTools console; JShotz does not wrap console
methods or attribute website warnings to the extension. Browser-process crash dumps are not
accessible to the extension. Error bursts above
100 events/second are explicitly marked and suppressed to keep recording responsive.
These logs correlate activity with a crash; native Chrome failures still require the matching
browser crash report/dump to establish the underlying cause.

While recording, the popup shows an estimated memory pressure and screen-buffer usage. It reports
JavaScript heap headroom when the browser exposes it and adjusts speculative screen prebuffering
under pressure. Browser APIs do not reliably expose free physical system RAM.

JShotz updates one `JShotz-interim.pdf` after screenshot 5 and every five screenshots after that.
It overwrites that same file in the selected capture folder or in the session's Downloads folder,
so it does not create a new backup file for every checkpoint. A successful final PDF or Word save
removes the interim PDF. **Stop without document**, a browser crash, or an accidental browser close
keeps the latest interim PDF available.

If the browser restarts during an active recording, JShotz ends that recording safely instead of
binding it to whichever tab is currently open. The popup reports the interruption, retains the
stored screenshots, and offers **Generate evidences**. The **Capture folder:** line shows the
original destination, which JShotz saved when the recording started. Click **Continue recording** to
resume the same session there with the next screenshot number. Downloads recordings continue in
the same `Downloads/Jshotz/<session>` folder without a picker. Selected-folder recordings accept only
the original folder, so choose that folder again if the browser asks. Start a new recording for a
new flow.

To continue a folder-backed flow after a browser or extension crash, use **Resume capture from
folder**, choose that folder, then click **Start recording**. JShotz loads that folder's screenshots,
starts at the next number, and includes the old and new screenshots in its checkpoint and final
documents. If the selected folder has no previous PNG or JPEG screenshots, Start recording creates a
new recording there and writes the current flow to it.

If Chrome no longer grants write access to that selected folder, recording still continues and new
screenshots go to the normal Downloads session folder. Use **Reconnect capture folder** when you
want later screenshots and final documents to write directly to the original folder again.
Reconnecting an empty selected folder is supported and confirms that the current flow will be
captured there.

If Chrome says JShotz needs access after a redirect, open the JShotz popup on the current page and
continue recording. For flows that move between websites, set JShotz **Site access** to **On all
sites** in Chrome's extension details.

---

## Updating the extension

Unzip the new JShotz package, load the folder containing `manifest.json` from
`chrome://extensions` or `edge://extensions`, and make sure only one JShotz copy is enabled.
Then close and reopen any browser tab that was already open during the update before recording.
Chrome may retain an **Extension context invalidated** error for an old page script; delete that
error card after reopening the tab.

---

## Capturing a screenshot manually

| To do this | Do this |
|---|---|
| Capture an instant screenshot | Press **Alt+Shift+K**, or click **Instant screenshot** |
| Capture the whole page | Press **Alt+Shift+J**, or click **Capture whole page** |
| Capture the shared screen | When screen sharing is live, click **Capture shared screen**, or press **Alt+Shift+D**. DevTools is included if it is visible. |
| Add a screenshot from another application | Copy the image (for example, **Win+Shift+S**), return to the recording tab, and click **Clipboard screenshot** in JShotz. |

Clipboard screenshots are inserted into the running flow under **Relevant Screenshots from
Clipboard** and included in PDF/Word evidence unless deselected. Recording must be active and
not paused. Allow clipboard access if prompted; updating the extension may require approval of
the new clipboard-read permission. The clipboard is read only when you click the button.

In **Screen / window** mode, JShotz also captures settled visual changes in DevTools automatically.
This covers opening each API request, switching among Headers, Payload, and Response, and scrolling
those panels. Up to 10 frames are buffered before document processing, with a lower limit under
memory pressure, so quick follow-up actions are retained. When stopping with documents, wait for
**The document is being created. Please wait...**; JShotz drains accepted frames into the final list
before creating PDF or Word output.
JShotz drains accepted frames into the final list before creating PDF or Word output.

---

## Getting the whole page in one shot

Turn on **"Whole-page shots for manual captures"** in settings. **Alt+Shift+J** and
**Capture whole page** capture the entire scrollable document when direct Chromium capture is available.
Automatic clicks, scrolling, field edits, and navigation always save one normal screenshot of the
currently visible page area, including narrow responsive layouts and Chrome DevTools Device Mode.

Very long direct captures are saved as adjacent, numbered parts instead of one oversized image. The
parts remain in order when you export a document. A progress bar appears in the popup and on the page
while a direct whole-page capture is running, then disappears when it finishes.

If direct whole-page capture is unavailable, including in Chrome DevTools Device Mode, Firefox, or
when another debugger is attached, JShotz saves one visible screenshot instead. It does not scroll the
document or an inner page pane to build a capture. **Instant screenshot** captures the current visible
browser frame. **Capture Screen + DevTools** captures the retained shared-screen frame.

For ordinary direct captures, Chrome may show a "started debugging this browser" banner for a moment.

---

## Saving documents while you continue

Click **Save checkpoint (Shift+Ctrl+S)** at any point to open a compact save dialog. Enter the custom
base name, select PDF, Word, or both, and save a checkpoint without stopping the recording. The
current screenshots, numbering, and output selection remain available for later work. A toast
reports the save result.

The checkpoint document is written alongside the active session's other output. The **Preselect
PDF in output dialogs** option controls the initial format choice; each dialog always lets you
choose PDF, Word, or both.

## Modal windows

JShotz captures a modal once when it opens. While a fixed modal is visible, scrolling the page
behind it does not create screenshots. A large modal with a real scrollable body is captured when
you scroll substantially inside it; small modal scroll areas are ignored. Modal buttons, edits,
and selected values create one settled screenshot each. Non-scrollable modals are exported as a
compact modal-only image instead of a full-page duplicate. Cookie-consent banners and other wide
in-page consent overlays stay in the full viewport capture with the page behind them.

---

## Choose output screenshots and add notes

Every captured screenshot starts selected for document output. Before a checkpoint, final export, or
post-stop evidence generation:

1. Clear the checkbox beside any screenshot you do not want in the document.
2. Use **Select all** to include every screenshot again.
3. Use **Show older screenshots** when the recording has more than 50 captures.
4. Enter an optional note of up to 50 characters under a screenshot. A saved note appears after
   that screenshot's heading in brackets in PDF and Word output.

Your selection remains with the active or most recently kept recording when the popup closes. Only
selected screenshots appear in checkpoint, final, and evidence documents. Evidence generation remains
available until you start a new recording.

---

## Resume an interrupted capture

1. Open the page where you want to continue the flow.
2. Click **Resume capture from folder** in the popup.
3. Choose that folder in the native folder dialog and allow read/write access.
4. Click **Start recording**. JShotz refreshes the **Screenshots** list with the earlier files and
   captures the current page as the next screenshot.

When the selected folder has no previous PNG or JPEG screenshots, JShotz treats it as the current
flow's output folder instead. Start recording begins a new recording there and confirms that captures
are being written to the selected folder. Without selecting a resume folder, Start recording always
creates a fresh session and Downloads folder after a stop or browser restart.

New PNG files, checkpoint and final PDF/Word documents, and the refreshed `flow-manifest.json` are written
to that same selected folder. No browser tab is opened for this action. It is available in Chrome
and Edge; Firefox can record normally but cannot write directly into an arbitrary existing folder.
If Chrome or Edge asks for folder access again while an active folder-backed recording remains open,
the button becomes **Reconnect capture folder**. After a browser restart, choose **Resume capture
from folder** instead.

---

## Shortcuts and common fixes

- `Alt+Shift+J`: capture the whole page while the page has focus.
- `Alt+Shift+K`: capture an instant screenshot of the current browser view.
- `Alt+Shift+D`: capture the retained shared-screen source, including DevTools when visible. It is
   available while screen sharing remains live; normal flow capture may stay in Tab or API mode.
- `Shift+Ctrl+S`: open the checkpoint save dialog and keep recording after it is saved.
- `Ctrl+S`: open the final save dialog, save the chosen output, and stop recording without opening
   the file location.
- `Ctrl+Alt+S`: open the final save dialog, save the chosen output, stop recording, and open its
   browser-download location.

You can change extension shortcuts at `chrome://extensions/shortcuts` or the Firefox equivalent.
If a page was open while JShotz was installed, reloaded, or updated, refresh that page before
recording. Browser internal pages and the extension store cannot be recorded because browsers
protect them from extensions.

When DevTools is detected, the popup preselects **Screen / window (DevTools + taskbar)**. Opening DevTools during a recording offers the share helper; once you share the screen JShotz switches to Screen + DevTools, and keeps capturing in the original Tab or API mode until then. Closing a detected DevTools session switches back to Tab viewport and keeps capturing; a healthy share is kept for when DevTools reopens. No DevTools signal by itself does not revert a manually selected Screen mode.

Every screenshot in the **Screenshots** list starts checked. Clear the checkbox beside any frame
you do not want in output. **Select all** is checked while every frame is included and clears
when any individual frame is removed. The choice remains for the current recording if the popup
closes and is reopened.

To remove screenshots for good, check them and click **Delete** (left of **Select all**; enabled
only while something is checked) and confirm. The images, stored frames, interim PDF and
`flow-manifest.json` entries are removed together, so documents never show a mismatched heading
and screen. This works while recording and after a stop, until you start a new recording.

The popup shows a **Capture folder:** line naming the folder in use or remembered from an earlier session. Use **Choose a different folder** to change it, or **Detach folder** to forget it; a fresh Downloads recording also forgets an old folder, so nothing is reattached by surprise.
Downloads recordings show `Downloads/Jshotz/<custom-session-name>`, not **None**, immediately after
starting, while paused, and after reopening the popup. The saved destination remains visible for
finished evidence. A permission-recovery hint names any temporary Downloads destination.
Long folder paths wrap onto multiple lines so the full destination stays visible.

After resuming a folder, the same selection list contains the earlier and newly captured screenshots.
Only checked screenshots are included in checkpoint and final documents. Notes entered under a
screenshot are retained in the active recording and written as `[note]` after its heading.

---

## Where do my files go?

Everything is saved under your Downloads folder:

```
Downloads/Jshotz/JShotz_<date-time>/
```

JShotz prompts for this session-folder name before recording and pre-fills the timestamped standard.
You can replace it with an evidence name that suits the flow.

This includes your screenshots, selected PDF and/or Word documents, evidence documents, and a technical
`debugLog` inside `flow-manifest.json` for troubleshooting. The log is stored in the extension
background while you record, so it never interrupts a recording with a separate download prompt.

In every save dialog, **Evidence folder** is greyed out and read-only. The separate **File name**
field is editable and defaults to `<evidence-folder>_<date-time>`. Keep the default or enter your
own base name; PDF and Word use the same name with `.pdf` and `.docx` extensions.

Evidence output uses the same folder as the stopped recording. If a selected evidence filename already
exists in either requested format, JShotz appends the same `_<date-time>` suffix to both document
names instead of replacing existing files.

**Purview labeling:** JShotz does not apply the organization's **Internal** sensitivity label.
Existing Word metadata saying `Internal` is not a Purview label. Apply the genuine label to both
documents using an approved organizational labeling tool before sharing. Automatic labeling needs
an IT-approved native MIP SDK integration, tenant label policy/ID, appropriate licensing, and
Microsoft Entra app permissions and sign-in; see the user guide for prerequisites.
If Word asks you to label before editing, select **Internal**, click **Apply**, and save.
Label the separately generated PDF as well; the Word label is not copied to that PDF.

When you resume from a folder, JShotz writes new files directly beside the earlier screenshots in
the folder you selected instead of creating a new Downloads session folder.

---

## Multiple tabs

If the page you're recording opens a new tab (like a sign-in redirect), JShotz follows it
automatically. Switching back and forth between tabs keeps capturing wherever you are. Pausing
does not remove those tracked tabs or child windows, so continuing follows the same browser flow.

---

## Need help?

If something doesn't look right, note roughly when it happened and what you were doing, and
share that along with the screenshot in question.
