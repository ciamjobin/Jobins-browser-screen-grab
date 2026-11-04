# Troubleshooting Guide: Stale Screenshot Descriptions

## Problem Recap

The user reported that the final JShotz output document showed repeated screenshots with stale action descriptions. The last 10 screenshots (frames 12-21) all appeared visually identical with MD5 hash `6676BCF9`, yet had different action labels and descriptions.

## Root Cause Analysis

With the enhanced logging, we can now precisely identify when this occurs:

### Scenario: Page Navigation Captured Late

1. **User action triggers capture request** (e.g., clicking "Submit" button)
   - `CAPTURE_REQUEST #42 reason=click label="Submit" expectedUrl=/auth expectedTitle="Auth Page" bufferedViewport=true`
   - Viewport is buffered showing the button being clicked

2. **Request queued for execution**
   - Browser processes the click, which triggers navigation
   - But capture hasn't executed yet—it's waiting in the queue

3. **By the time capture executes, page has navigated**
   - `PERFORM_CAPTURE #42 page-settled reason=click title="Dashboard" url=/dashboard`
   - Actual page is now /dashboard (navigation completed)
   - But buffered viewport still shows /auth (the click moment)

4. **Buffered frame is used for screenshot**
   - `GRAB_PNG #42 source=buffered-viewport urlMatch=false`
   - Note: `urlMatch=false` indicates frame URL doesn't match expected settled page
   - Screenshot shows the button click, not the result

5. **Stored with mismatched metadata**
   - `CAPTURE_STORED #N request=42 reason=click "Submit" title="Dashboard" url=/dashboard`
   - Screenshot visually shows Auth page, but metadata says Dashboard
   - This creates the "stale description" effect

## How to Diagnose This With Logs

### Step 1: Extract and Open the Debug Log

After recording a session that exhibits the problem:

1. Open JShotz popup
2. Click "Advanced" → "Download debug log"
3. Save the text file
4. Or extract `debugLog` from the flow-manifest.json file

### Step 2: Look for the Symptom Pattern

Search the log for these patterns:

```
GRAB_PNG source=buffered-viewport urlMatch=false
```

This log entry indicates that a buffered frame was used but its URL doesn't match the settled page. This is the root cause of stale descriptions.

### Step 3: Correlate Captures to Screenshots

For each problematic entry, trace backwards:

1. Find the `GRAB_PNG #N` line (N = request sequence)
2. Find the corresponding `CAPTURE_REQUEST #N` line
3. Compare the `expectedUrl` in the request with the `url` in the final `CAPTURE_STORED`

**Example:**

```log
CAPTURE_REQUEST #42 reason=click label="Submit" 
  expectedUrl=/auth expectedTitle="Login Page" bufferedViewport=true

[... time passes, page navigates ...]

PERFORM_CAPTURE #42 page-settled reason=click title="Dashboard" url=/dashboard

GRAB_PNG #42 source=buffered-viewport urlMatch=false

PERSIST_CAPTURE #42 seq=12 hash=6676BCF9 reason=click label="Submit" 
  title="Dashboard" url=/dashboard

CAPTURE_STORED #12 request=42 reason=click "Submit" 
  title="Dashboard" url=/dashboard
```

**Analysis:**
- Request #42 expected /auth but settled on /dashboard
- Screenshot #12 shows the buffered frame (from /auth, visual click moment)
- But metadata says /dashboard (where action led)
- This creates mismatch: screenshot shows click, description says result

### Step 4: Identify Duplicate Stale Frames

Look for sequences of captures with the same hash:

```log
GRAB_PNG #40 source=buffered-viewport urlMatch=false
PERSIST_CAPTURE #40 seq=10 hash=6676BCF9 ... title="Dashboard"

GRAB_PNG #41 source=buffered-viewport urlMatch=false  
PERSIST_CAPTURE #41 seq=11 hash=6676BCF9 ... title="Dashboard Page 2"

GRAB_PNG #42 source=buffered-viewport urlMatch=false
PERSIST_CAPTURE #42 seq=12 hash=6676BCF9 ... title="Form Page"

SKIP (duplicate) #43 seq=13 hash=6676BCF9
SKIP (duplicate) #44 seq=14 hash=6676BCF9
```

**What's happening:**
- Frames #40, #41, #42 all have same hash (6676BCF9)
- They're all from buffered viewport captures where URL didn't match
- They're likely all showing the same visual content (stuck on one page)
- Later frames #43, #44 are skipped as duplicates
- But earlier unique-hash frames still made it into output
- Each has different metadata because page settled on different states

## How to Reproduce the Issue (For Testing)

1. Start JShotz recording
2. Navigate to page with a form
3. Fill out form and submit (which navigates to confirmation page)
4. Immediately do another action (like navigate via browser back button) while page is loading
5. Perform more actions in quick succession

The rapid navigation + queue delays will cause buffered frames to be used with mismatched metadata.

## How to Fix This Issue (Code Changes)

The enhanced logging helps identify the problem. To fix it programmatically, options include:

### Option A: Detect and Adjust Metadata (Recommended)

When `urlMatch=false` is detected in `grabPngDataUrl()`, adjust the stored metadata to use the buffered frame's actual URL instead of the settled page URL:

```javascript
if (captureRequest.bufferedViewportDataUrl) {
  // Use buffered frame's metadata, not settled page's
  capture.url = captureRequest.bufferedViewportUrl;
  capture.title = captureRequest.bufferedViewportTitle;
  logLine(`USING_BUFFERED_METADATA reason=${reason} bufferedUrl=${capture.url} settledUrl=${settledPage.url}`);
}
```

This way, the screenshot and its metadata will be in sync: both show the buffered frame state.

### Option B: Skip Buffered Frame if URL Doesn't Match

Discard the buffered frame if page navigated, re-capture instead:

```javascript
if (captureRequest.bufferedViewportDataUrl && 
    captureRequest.bufferedViewportUrl !== settledPage.url) {
  logLine(`DISCARDING_STALE_BUFFERED_FRAME reason=${reason} diff=navigation`);
  captureRequest.bufferedViewportDataUrl = null;
  // Fall back to live capture
}
```

This ensures only frames matching the settled page metadata are used.

### Option C: Separate "Shown vs Intended" in Metadata

Store both the buffered frame's context and the settled context:

```javascript
const entry = {
  sequence,
  reason,
  label,
  url,                    // Settled page URL (where action led)
  title,                  // Settled page title
  shownUrl,               // Where buffered frame actually came from
  shownTitle,
  urlMismatch: url !== bufferedUrl
};
```

This lets the document/UI show "Action: Submit Form on /auth → Result: /dashboard" with transparency.

## Prevention Best Practices

### For Users:

1. **Avoid rapid navigation**: Allow each page to fully load before taking next action
2. **Check recorded output**: Review the exported document to catch stale descriptions
3. **Increase page settle wait**: In JShotz settings, increase "Page Settle Wait" time (default 300ms) to give buffered requests time to mature

### For Developers:

1. **Monitor the logs**: Regularly check for `urlMatch=false` patterns in test captures
2. **Add tests**: Create test cases that trigger rapid navigation and verify logs show clear correlation
3. **Consider timeout logic**: If a capture request sits in queue too long (>5s), discard buffered frame and re-capture

## Verification After Fix

After applying a fix, verify by:

1. Reproducing the rapid-navigation scenario
2. Extracting and reviewing the debug log
3. Checking for these patterns:
   - No more `urlMatch=false` entries (Option B)
   - Or `shownUrl` matches the buffered frame's actual page (Option C)
   - Or no duplicate hashes with different metadata (successful dedup)
4. Exporting document and verifying action descriptions match screenshot content

## Example: Working Log vs Broken Log

### Working Log (No Stale Descriptions)

```log
CAPTURE_REQUEST #1 reason=click label="Submit" expectedUrl=/auth expectedTitle="Login"
PERFORM_CAPTURE #1 page-settled reason=click title="Dashboard" url=/dashboard
GRAB_PNG #1 source=live-tab-capture
PERSIST_CAPTURE #1 seq=1 hash=A1B2C3D4 title="Dashboard" url=/dashboard
CAPTURE_STORED #1 reason=click "Submit" title="Dashboard" url=/dashboard
```

Screenshot shows Dashboard, description says "clicked Submit button on Login (navigated to Dashboard)". Clear correspondence.

### Broken Log (Stale Descriptions - Before Fix)

```log
CAPTURE_REQUEST #1 reason=click label="Submit" expectedUrl=/auth
BUFFER_VIEWPORT reason=click url=/auth title="Login"
PERFORM_CAPTURE #1 page-settled reason=click title="Dashboard" url=/dashboard
GRAB_PNG #1 source=buffered-viewport urlMatch=false
PERSIST_CAPTURE #1 seq=1 hash=6676BCF9 title="Dashboard" url=/dashboard
CAPTURE_STORED #1 reason=click "Submit" title="Dashboard" url=/dashboard
```

Screenshot shows Login page (buffered frame), but description says "Dashboard". This is the stale description problem.

## Questions? 

Review the [LOGGING_ENHANCEMENTS.md](LOGGING_ENHANCEMENTS.md) file for complete reference on all logging points.
