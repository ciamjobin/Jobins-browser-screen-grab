# JShotz Logging Quick Reference

## Log Entry Format

All log entries follow this pattern:
```
EVENT_NAME [#sequence] [attribute=value ...]
```

**Timestamp**: Automatically added by `logLine()` function  
**Thread ID**: Not included (single-threaded extension)  
**Log Level**: Not used (all entries at INFO level)

## Critical Log Points

| Phase | Log Entry | Shows |
|-------|-----------|-------|
| **Request** | `CAPTURE_REQUEST #N` | When capture queued, expected page state |
| **Buffer** | `BUFFER_VIEWPORT` | Frame captured at user action moment |
| **Settle** | `PERFORM_CAPTURE #N page-settled` | Actual page after load completes |
| **Stale?** | `CAPTURE_SKIPPED_STALE #N` | Page navigated away (capture aborted) |
| **Grab** | `GRAB_PNG #N source=...` | Which frame source used |
| **Match?** | `urlMatch=false` or `urlMatch=true` | Does buffered frame match settled page? |
| **Hash** | `hash=ABC123DE` | Visual content fingerprint |
| **Dedup** | `SKIP (duplicate)` or `PERSIST_CAPTURE #N stored` | Keep or skip frame? |
| **Store** | `CAPTURE_STORED #M request=N` | Final sequence & request correlation |

## Sequence Numbers

- **Request Sequence** (`#N` in `CAPTURE_REQUEST`): Incremental ID for each capture request
- **Storage Sequence** (`#M` in `CAPTURE_STORED`): Final position in output (1-300)
- **Link via request sequence**: Find where a request ended up in final output

Example: `CAPTURE_REQUEST #42` → ... → `CAPTURE_STORED #12 request=42`

## Frame Hash

- **Purpose**: Uniquely identify visual content
- **Type**: MD5 hash of raw PNG data
- **Use**: Detect duplicate frames or verify consistency
- **Example**: `6676BCF9` 

Multiple captures with same hash = likely duplicates or stuck page

## Common Diagnostic Scenarios

### Scenario 1: Stale Description
```
GRAB_PNG #42 source=buffered-viewport urlMatch=false
CAPTURE_STORED #12 request=42 title=Dashboard url=/dashboard
```
→ Screenshot shows old content but metadata says Dashboard

**Fix**: Use buffered frame's URL instead of settled URL

---

### Scenario 2: Repeated Identical Screenshots
```
SKIP (duplicate) #43 hash=6676BCF9
SKIP (duplicate) #44 hash=6676BCF9  
SKIP (duplicate) #45 hash=6676BCF9
```
→ Many captures rejected as duplicates

**Why**: Page stuck showing same content, multiple captures deduped  

**Check**: Look for a single `CAPTURE_STORED` with that hash

---

### Scenario 3: Unexpected Missing Screenshot
```
CAPTURE_REQUEST #42
CAPTURE_SKIPPED_STALE #42 expectedUrl=/auth actualUrl=/dashboard
```
→ Request created but screenshot not stored

**Why**: Page navigated away before capture executed

**Check**: Was user action interrupted by navigation?

---

### Scenario 4: Frame Source Variance
```
GRAB_PNG #40 source=buffered-viewport
GRAB_PNG #41 source=live-screen
GRAB_PNG #42 source=live-tab-capture
```
→ Different screenshots used different sources

**Why**: Settings/state changes or fallback from unavailable buffered frame

**Check**: Verify all stored frames are consistent quality

---

## Log Search Patterns

### Find All Buffered Frames
```
grep "GRAB_PNG.*buffered" debug.log
```

### Find All Mismatches
```
grep "urlMatch=false" debug.log
```

### Find All Duplicates Skipped
```
grep "SKIP (duplicate)" debug.log
```

### Find All Stale Captures Rejected
```
grep "CAPTURE_SKIPPED_STALE" debug.log
```

### Trace One Request
```
grep "#42" debug.log | sort
```

### Count Stored Screenshots
```
grep "CAPTURE_STORED" debug.log | wc -l
```

### Find Screenshots with Wrong URL
```
awk '/CAPTURE_STORED/ {
  if ($NF !~ /url=\/expected/) print $0
}' debug.log
```

---

## Log Attributes Reference

### CAPTURE_REQUEST
- `reason`: Why capture (click, navigation, focus, etc.)
- `label`: Custom action label
- `expectedUrl`: URL before page settles
- `expectedTitle`: Page title before settle
- `bufferedViewport`: Viewport frame prebuffered?
- `bufferedScreen`: Screen frame prebuffered?

### GRAB_PNG
- `source`: Frame source (buffered-viewport|buffered-screen|live-screen|live-tab-capture)
- `urlMatch`: Does buffered frame's URL match settled page? (true|false)

### PERSIST_CAPTURE
- `seq`: Final storage sequence number (1-300)
- `hash`: Frame content hash (MD5)
- `reason`: Capture reason
- `label`: Action label
- `title`: Screenshot title
- `url`: Screenshot URL

### CAPTURE_STORED
- `request`: Request sequence (links to CAPTURE_REQUEST)
- `reason`: Capture reason
- `mode`: Capture mode (tab|screen|api)
- `title`: Final stored title
- `url`: Final stored URL
- `apiCalls`: Number of API calls logged
- `elapsed`: Time from request to storage (ms)

---

## Interpreting URL Comparisons

```
CAPTURE_REQUEST #42 expectedUrl=/auth
PERFORM_CAPTURE #42 page-settled url=/dashboard
GRAB_PNG #42 source=buffered-viewport urlMatch=false
```

**Interpretation:**
- Expected: /auth (where action was taken)
- Actual: /dashboard (where page navigated)
- Buffered frame: /auth (from action moment)
- Match: NO (buffered=/auth vs settled=/dashboard)

**Result:**
- Screenshot shows: /auth (click moment, buffered frame)
- Metadata says: /dashboard (navigation result)
- **This is the "stale description" problem**

---

## Performance Metrics

### Check Capture Time
```
grep "CAPTURE_STORED" debug.log | awk '
  {
    match($0, /elapsed=([0-9]+)ms/, a)
    sum += a[1]
    count++
  }
  END {
    print "Average:", sum/count "ms"
    print "Total captures:", count
  }'
```

### Identify Slow Captures
```
grep "elapsed=[5-9][0-9][0-9][0-9]ms|elapsed=[0-9][0-9][0-9][0-9]ms" debug.log
```

### Deduplication Ratio
```
echo "Requested: $(grep -c "CAPTURE_REQUEST" debug.log)"
echo "Stored: $(grep -c "CAPTURE_STORED" debug.log)"
echo "Skipped: $(grep -c "SKIP (duplicate)" debug.log)"
```

---

## Error Detection

### All Stale Capture Rejections
```
grep "CAPTURE_SKIPPED_STALE" debug.log
```

### Folder Write Failures
```
grep "FILE_SAVE status=failed" debug.log
```

### Fallback to Downloads
```
grep "FOLDER_FALLBACK" debug.log
```

### Manifest Checkpoint Failures
```
grep "CAPTURE_MANIFEST_CHECKPOINT_FAILED" debug.log
```

---

## Common Problems & Fixes

| Problem | Log Evidence | Fix |
|---------|--------------|-----|
| Stale descriptions | `urlMatch=false` | Use buffered frame's URL |
| Many duplicates | Many `SKIP (duplicate)` | Increase page settle wait |
| Missing screenshots | `CAPTURE_SKIPPED_STALE` | Allow longer for page to settle |
| Wrong frame source | `source=live-tab-capture` when buffered expected | Check framebuffer availability |
| Slow export | `elapsed=5000ms+` entries | Investigate why capture takes long |

---

## For Support

When reporting an issue:

1. **Extract debug log** from JShotz output
2. **Search for pattern** matching your issue (use tables above)
3. **Share relevant excerpt** (5-10 lines before/after problem)
4. **Include version** from JShotz settings

Example issue report:
```
"Screenshots #12-21 all show login page with stale 'Dashboard' descriptions"

Relevant log excerpts:
- GRAB_PNG #42 source=buffered-viewport urlMatch=false
- CAPTURE_STORED #12 request=42 title=Dashboard url=/dashboard
- [5 more SKIP (duplicate) entries with same hash]

JShotz version: 3.14.7
Recording mode: Tab viewport
Page settle wait: 300ms
```

---

## Log File Location

The debug log is embedded in:
- `flow-manifest.json` (in export folder) → `debugLog` array
- Or download via JShotz popup → Advanced → Download debug log

---

## Limitations

- Logs are not real-time (buffered until exported)
- Personal data (URLs, titles) included in logs
- Maximum 300 captures stored (older logs overwritten)
- Timestamps are relative to extension start, not wall-clock time

---

*For complete details, see [LOGGING_ENHANCEMENTS.md](LOGGING_ENHANCEMENTS.md) and [TROUBLESHOOTING_STALE_SCREENSHOTS.md](TROUBLESHOOTING_STALE_SCREENSHOTS.md)*
