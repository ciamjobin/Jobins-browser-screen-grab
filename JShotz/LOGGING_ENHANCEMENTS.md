# JShotz Screenshot Logging Enhancements

## Overview

Enhanced logging has been added to track each screenshot through the entire pipeline from capture request creation to final storage. This allows correlation between user actions, buffered frames, actual captures, and stored screenshots in the final document.

## Problem Statement

The final JShotz output document was showing repeated screenshots with stale action descriptions. Key issues:
- Screenshots captured late in the process were duplicated with identical visual content (same MD5 hash)
- Action descriptions did not match the actual captured frame content
- Buffered viewport frames were captured at the time of user action but stored with metadata from after navigation completed
- No clear log trail showing which capture request produced which screenshot

## Solution: Enhanced Frame Journey Logging

Four new logging helper functions track screenshots through the pipeline:

### 1. `logCaptureRequest(sequence, captureRequest)`
**When:** Called in `captureNow()` when a capture request is created (line 843)
**Logs:**
- Request sequence number (correlation ID)
- Capture reason (click, navigation, etc.)
- Action label (if provided)
- Expected URL and title before page settles
- Whether viewport or screen frames are buffered

**Example:**
```
CAPTURE_REQUEST #42 reason=click label="Login Button" 
  expectedUrl=/auth expectedTitle=Login Page 
  bufferedViewport=true bufferedScreen=false
```

### 2. `logScreenshotFrame(sequence, title, url, reason, label, action)`
**When:** Called at multiple points during capture lifecycle
**Logs:**
- Sequence number (stored screenshot index)
- Action lifecycle point (persisting/stored_folder/stored_downloads/fallback_download)
- Reason and label from request
- Title and URL at storage time
- Actual browser action that triggered capture

**Example:**
```
SCREENSHOT_FRAME #12 action=stored_folder reason=click label="Submit" 
  title="Dashboard" url=/dashboard
```

### 3. `logCaptureDedupe(sequence, reason, label, status)`
**When:** Called when deduplication check runs (line 3141)
**Logs:**
- Sequence number
- Whether frame was skipped as duplicate or kept
- Reason and label

**Example:**
```
CAPTURE_DEDUPE #12 click "Submit" status=skipped_duplicate
```

## New Log Points in Capture Pipeline

### Buffer Phase
**`bufferActionViewport()` (line 799-806)**
```
BUFFER_VIEWPORT reason=click url=/page1 title="Page 1"
```
Logged when viewport screenshot is buffered at time of user action.

### Perform Capture Phase
**`performCapture()` entry (line 2934-2937)**
```
PERFORM_CAPTURE #42 page-settled reason=click title="Page 2" url=/page2
```
Logged after page settle wait completes and URL/title are verified.

**`grabPngDataUrl()` (line 998-1014)**
```
GRAB_PNG #42 source=buffered-viewport urlMatch=false
GRAB_PNG #42 source=live-screen
GRAB_PNG #42 source=live-tab-capture
```
Logged showing which frame source was used:
- `buffered-viewport`: Frame buffered at user action time
- `buffered-screen`: Screen frame buffered from screen share
- `live-screen`: Fresh screen capture
- `live-tab-capture`: Fresh tab viewport capture

**`grabSettledTransitionFrame()` (line 1050-1054)**
```
TRANSITION_FRAME #42 kept=first firstRatio=0.950 secondRatio=0.420 reason=navigation
TRANSITION_FRAME #42 kept=second firstRatio=0.650 secondRatio=0.890 reason=navigation
```
Logged for page navigation events showing which frame was kept based on painted content ratio.

### Persist Phase
**`persistCapture()` entry (line 3167-3171)**
```
PERSIST_CAPTURE #42 seq=12 hash=6676BCF9 reason=click label="Submit" 
  title="Dashboard" url=/dashboard
```
Logged with frame hash before deduplication check.

**After dedup check (line 3179)**
```
SKIP (duplicate) #42 seq=12 hash=6676BCF9 lastHash=6676BCF9 
  reason=click "Submit" mode=tab fullPage=n/a
```
Logged when frame is skipped as duplicate, showing hash comparison.

**After successful storage (line 3181)**
```
PERSIST_CAPTURE #42 stored hash=6676BCF9 newSequence=12
```
Logged after frame passes dedup check and is stored.

**Final storage log (line 3291-3296)**
```
CAPTURE_STORED #12 request=42 reason=click "Submit" mode=tab fullPage=n/a 
  title="Dashboard" url=/dashboard apiCalls=0 elapsed=523ms
```
Logged after screenshot is finalized and stored in manifest.

### File Storage
**`logFileSave()` calls (line 3200-3217)**
```
FILE_SAVE status=completed type=png destination=selected-folder filename=012_2026-10-08_Login-Submit.png
FILE_SAVE status=requested type=png destination=downloads filename=download/012_2026-10-08_Login-Submit.png
```
Logged when PNG is written to disk.

### Stale Capture Detection
**`matchesExpectedPage()` rejection (line 2938-2943)**
```
CAPTURE_SKIPPED_STALE #42 click expectedUrl=/auth actualUrl=/dashboard 
  expectedTitle="Login" actualTitle="Dashboard" diff=changed
```
Logged when page navigates away before capture executes, showing the mismatch.

## Frame Journey Correlation

To trace a single screenshot from request to final output:

1. **User performs action** → `BUFFER_VIEWPORT` (frame captured at action time)
2. **Capture queued** → `CAPTURE_REQUEST #42` (request created with expected URL)
3. **Page settles** → `PERFORM_CAPTURE #42 page-settled` (URL/title verified)
4. **Frame grabbed** → `GRAB_PNG #42 source=buffered-viewport` (which source used)
5. **Frame stored** → `PERSIST_CAPTURE #42 seq=12 hash=...` (assigned sequence #12)
6. **File written** → `FILE_SAVE status=completed ... filename=012_...`
7. **Manifest updated** → `CAPTURE_STORED #12 request=42` (final state)

All steps linked by:
- **Request sequence** (#42): Created capture request identifier
- **Frame hash** (6676BCF9): Unique visual content identifier
- **Final sequence** (#12): Position in final screenshot sequence

## Interpreting Logs for Troubleshooting

### Issue: Repeated Screenshots with Stale Metadata
Look for patterns in logs:
1. Multiple `CAPTURE_REQUEST` entries with same expected URL
2. Multiple `SKIP (duplicate)` entries with same hash
3. `GRAB_PNG source=buffered-viewport` with `urlMatch=false` (frame from before navigation)
4. Final `CAPTURE_STORED` entry with URL from before navigation occurred

**Root cause**: User action triggered capture request, but page navigated before screenshot was actually grabbed. Buffered viewport frame was used (showing old content) but metadata was from settled page.

### Issue: Missing Screenshots
Look for:
1. `CAPTURE_REQUEST #N` logged but no corresponding `CAPTURE_STORED` 
2. `CAPTURE_SKIPPED_STALE` entries showing page navigated away
3. No `GRAB_PNG` entry for that request sequence

**Root cause**: Capture request was rejected as stale because page navigated.

### Issue: Wrong Action Description
Look for:
1. `CAPTURE_REQUEST #42` with label="Click Button A"
2. `GRAB_PNG #42 source=buffered-viewport url=/page1`
3. `CAPTURE_STORED #12 request=42` with url=/page2

**Root cause**: Buffered frame was from page1 but settled page was page2. Action description reflects the buffered frame's page context.

## Configuration

Logging is written to the debug log in Chrome Storage using the existing `logLine()` function. The log is automatically included in the flow-manifest.json file that JShotz writes.

**Debug log access:**
1. In JShotz popup, click "Advanced" → "Download debug log"
2. Opens a text file containing all timestamped log entries
3. Search for specific request sequences, URLs, or frame hashes

## Example Log Session

```
CAPTURE_REQUEST #1 reason=focus label="(none)" expectedUrl=/ expectedTitle=JShotz Demo bufferedViewport=false bufferedScreen=false
BUFFER_VIEWPORT reason=focus url=/ title="JShotz Demo"
PERFORM_CAPTURE #1 page-settled reason=focus title="JShotz Demo" url=/
GRAB_PNG #1 source=live-tab-capture
PERSIST_CAPTURE #1 seq=1 hash=A1B2C3D4 reason=focus label=(none) title="JShotz Demo" url=/
FILE_SAVE status=completed type=png destination=downloads filename=download/001_2026-10-08_JShotz-Demo.png
CAPTURE_STORED #1 request=1 reason=focus mode=tab fullPage=n/a title="JShotz Demo" url=/ apiCalls=0 elapsed=145ms

CAPTURE_REQUEST #2 reason=click label="Login Button" expectedUrl=/auth expectedTitle=Login Page bufferedViewport=true bufferedScreen=false
BUFFER_VIEWPORT reason=click url=/login label="Login Button" title="Login - JShotz Demo"
PERFORM_CAPTURE #2 page-settled reason=click title="Dashboard" url=/dashboard
GRAB_PNG #2 source=buffered-viewport urlMatch=false
PERSIST_CAPTURE #2 seq=2 hash=E5F6G7H8 reason=click label=Login Button title="Dashboard" url=/dashboard
FILE_SAVE status=completed type=png destination=downloads filename=download/002_2026-10-08_Dashboard.png
CAPTURE_STORED #2 request=2 reason=click "Login Button" mode=tab fullPage=n/a title="Dashboard" url=/dashboard apiCalls=1 elapsed=892ms
```

In this example, screenshot #2 shows the Dashboard (correct navigation outcome) but was captured using a buffered frame from the Login page. The title/URL in `CAPTURE_STORED` show the settled page (/dashboard), which is correct.

## Testing the Enhancements

1. Start a JShotz recording
2. Perform a sequence of actions including page navigation
3. Complete the recording and export
4. Extract flow-manifest.json from output folder
5. Open and search the debugLog for:
   - Request sequences and their corresponding stored sequences
   - Frame hash transitions to find duplicates
   - `GRAB_PNG source=` to verify correct frame source
   - URL matches for buffered viewport frames

This provides complete traceability of each screenshot from request through storage.
