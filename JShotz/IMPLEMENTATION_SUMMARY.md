# JShotz Screenshot Logging Implementation Summary

## What Was Done

Enhanced the JShotz screenshot capture pipeline with comprehensive logging to track each screenshot through the entire processing flow, from initial capture request through final storage. This enables precise diagnosis of why screenshots end up with stale or incorrect action descriptions.

## Changes Made

### 1. New Logging Functions (background.js)

Added four specialized logging functions to track screenshot lifecycle:

#### `logCaptureRequest(sequence, captureRequest)`
- Logs when a capture request is queued
- Records: request sequence, reason, label, expected URL/title, buffered frame status
- Called in `captureNow()` after creating the request

#### `logScreenshotFrame(sequence, title, url, reason, label, action)`
- Logs at key points in screenshot lifecycle
- Records: screenshot storage sequence, action phase (persisting/stored/fallback), metadata
- Called during file save operations for complete audit trail

#### `logCaptureDedupe(sequence, reason, label, status)`
- Logs deduplication results
- Records: whether frame was kept or skipped, reason, label
- Called when duplicate frame detection runs

### 2. Enhanced Logging Points in Capture Pipeline

#### Buffer Phase
- **`bufferActionViewport()`** (line ~799-806)
  - Logs when viewport screenshot is buffered at user action time
  - Helps identify if buffered frame is stale (from before navigation)

#### Perform Capture Phase
- **`performCapture()` page-settled check** (line ~2934-2943)
  - Logs after page settles with actual URL/title from browser
  - Includes stale capture detection with URL/title comparison
  - Shows if page navigated away from expected location

#### Frame Grab Phase
- **`grabPngDataUrl()`** (line ~998-1014)
  - Logs which source was used: buffered viewport, buffered screen, or live capture
  - Includes URL match indicator for buffered viewport
  - Critical for identifying when stale buffered frames are used

- **`grabSettledTransitionFrame()`** (line ~1050-1054)
  - Logs for navigation events
  - Shows which captured frame was kept (first or second) and why (paint ratio)
  - Helps diagnose navigation frame selection

#### Persist Phase
- **`persistCapture()` entry** (line ~3167-3171)
  - Logs with frame hash before deduplication
  - Records: request sequence, final storage sequence, metadata
  - Links request to stored frame via sequence numbers

- **Deduplication result** (line ~3141, 3179, 3181)
  - Logs if frame was skipped as duplicate
  - Shows hash comparison and which sequence it would have used
  - Logs when frame passes dedup and is actually stored

- **Final storage log** (line ~3291-3296)
  - Comprehensive final log showing complete metadata
  - Records: stored sequence, request sequence, reason, label, URL, title, elapsed time
  - Serves as snapshot of what went into output

### 3. File Storage Logging
- **`logFileSave()` calls** during PNG export
- Tracks success/failure of file writes
- Records destination (selected folder vs downloads)

## Key Log Patterns for Troubleshooting

### To Trace a Single Screenshot:

1. Look for the final `CAPTURE_STORED #N` line
2. Note the `request=M` value (request sequence)
3. Search backwards for `CAPTURE_REQUEST #M`
4. Compare expected URL with actual URL in final storage
5. Find `GRAB_PNG #M` to see which frame source was used

### To Find Stale Descriptions:

Search for:
```
GRAB_PNG source=buffered-viewport urlMatch=false
```

This indicates a buffered frame with mismatched URL—exactly the scenario causing stale descriptions.

### To Find Duplicate Frames:

Search for multiple:
```
PERSIST_CAPTURE hash=6676BCF9
```

If same hash appears with different titles/URLs, you've found the duplicate-with-stale-metadata issue.

## How to Use These Logs

### Extract Debug Log:

1. Open JShotz popup
2. Click "Advanced" 
3. Click "Download debug log"
4. Open in text editor

### Or Extract from Manifest:

The `flow-manifest.json` file in the JShotz output folder contains:
- `debugLog`: Array of all log entries with timestamps
- `captures`: Array of screenshot metadata (title, URL, reason, etc.)

Parse the JSON to cross-reference requests with final captures.

### Example Diagnostic Queries:

**Find all buffered viewport captures:**
```
grep "GRAB_PNG source=buffered-viewport" debug.log
```

**Find mismatches:**
```
grep "urlMatch=false" debug.log
```

**Find skipped duplicates:**
```
grep "SKIP (duplicate)" debug.log
```

**Trace a specific request:**
```
grep "CAPTURE_REQUEST #42" debug.log
grep "#42" debug.log  # Find all entries for this request
```

## What This Enables

### For Users:
- **Diagnose problems**: Export debug log to see exactly what went wrong
- **Understand duplicates**: See why screenshots appear multiple times or with wrong descriptions
- **Verify captures**: Cross-check log against final document to find divergences

### For Developers:
- **Root cause analysis**: Precise correlation between requests and stored screenshots
- **Performance optimization**: See where captures spend time (buffer, settle wait, grab, persist)
- **Edge case detection**: Identify patterns that lead to stale descriptions
- **Testing**: Create test scenarios and verify logs show expected patterns

## Example Log Output

A successful capture with navigation:

```
BUFFER_VIEWPORT reason=click url=/login title="Login Page"
CAPTURE_REQUEST #5 reason=click label="Submit Login" expectedUrl=/login expectedTitle=Login Page bufferedViewport=true bufferedScreen=false
PERFORM_CAPTURE #5 page-settled reason=click title=Dashboard url=/dashboard
GRAB_PNG #5 source=buffered-viewport urlMatch=false
PERSIST_CAPTURE #5 seq=7 hash=ABC123DE reason=click label="Submit Login" title=Dashboard url=/dashboard
FILE_SAVE status=completed type=png destination=downloads filename=007_login_submit.png
CAPTURE_STORED #7 request=5 reason=click "Submit Login" mode=tab fullPage=n/a title=Dashboard url=/dashboard apiCalls=0 elapsed=456ms
```

**Analysis:**
- Request #5 captured a click on Login page
- Buffered viewport was taken at click time (Login page)
- But by persist time, page had navigated to Dashboard
- Screenshot stored with Dashboard metadata (correct—shows result)
- Log shows `urlMatch=false` indicating potential concern
- But since final metadata matches settled page, this is actually correct behavior

## Files Modified

- **flow-screenshot-extension/background.js**: 
  - Added 4 new logging helper functions
  - Enhanced 5 key capture pipeline functions with logging calls
  - Total: ~50 lines added (mostly logging statements)

## Backward Compatibility

- No breaking changes to capture pipeline
- All changes are logging-only (no behavioral changes)
- Existing screenshots will continue to work identically
- Only difference: more detailed debug log available

## Testing Recommendations

1. **Normal workflow**: Record a session without rapid navigation—verify logs show clean progression
2. **Rapid navigation**: Perform page transitions quickly—verify logs identify buffered frame mismatches
3. **Duplicate frames**: Perform identical actions repeatedly—verify dedup logs and hash comparisons
4. **Full page captures**: Use full-page mode—verify transition frame selection logs
5. **Export and check**: Export output and review flow-manifest.json debug log

## Next Steps

To resolve the original issue of stale screenshot descriptions:

### Option 1: Adjust Stored Metadata
When buffered viewport is used (`urlMatch=false`), store the buffered frame's URL/title instead of the settled page's.

### Option 2: Discard Stale Buffered Frames  
If page navigates away, discard buffered frame and re-capture instead.

### Option 3: Record Both States
Store separate "shownUrl"/"shownTitle" for buffered frame alongside settled "url"/"title".

### Option 4: Increase Settle Wait
Increase the default "Page Settle Wait" time to give capture queue time to mature before page changes.

The enhanced logging will show exactly which option to apply based on the specific scenario.

## References

- [LOGGING_ENHANCEMENTS.md](LOGGING_ENHANCEMENTS.md) - Complete reference guide for all logging points
- [TROUBLESHOOTING_STALE_SCREENSHOTS.md](TROUBLESHOOTING_STALE_SCREENSHOTS.md) - Diagnostic guide with examples
- flow-manifest.json - Contains debugLog array with all logged events
