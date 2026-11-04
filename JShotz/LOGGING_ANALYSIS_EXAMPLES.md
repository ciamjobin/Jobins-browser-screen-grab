# JShotz Log Analysis Examples

## Extracting and Parsing Logs

### Python: Parse flow-manifest.json

```python
import json
from collections import defaultdict

# Load the manifest
with open('flow-manifest.json', 'r') as f:
    manifest = json.load(f)

debug_log = manifest.get('debugLog', [])
captures = manifest.get('captures', [])

# Create lookup of request sequence -> storage sequence
request_to_storage = {}
for entry in debug_log:
    if 'CAPTURE_STORED' in entry['message']:
        # Parse: CAPTURE_STORED #12 request=42 ...
        msg = entry['message']
        stored = msg.split('#')[1].split(' ')[0]
        request = msg.split('request=')[1].split(' ')[0]
        request_to_storage[int(request)] = int(stored)

print(f"Total log entries: {len(debug_log)}")
print(f"Total captures: {len(captures)}")
print(f"Mapped requests to storage: {len(request_to_storage)}")
```

### JavaScript: Filter Buffered Viewport Issues

```javascript
async function findStaleDescriptions(flowManifestPath) {
  const manifest = await fetch(flowManifestPath).then(r => r.json());
  const debugLog = manifest.debugLog || [];
  
  const issues = [];
  const logMap = {};
  
  for (const entry of debugLog) {
    const msg = entry.message;
    
    // Track GRAB_PNG entries with urlMatch=false
    if (msg.includes('GRAB_PNG') && msg.includes('urlMatch=false')) {
      const requestSeq = msg.match(/#(\d+)/)?.[1];
      logMap[`grab_${requestSeq}`] = {
        type: 'stale_grab',
        requestSeq,
        timestamp: entry.timestamp
      };
    }
    
    // Track final storage
    if (msg.includes('CAPTURE_STORED')) {
      const storageSeq = msg.match(/#(\d+)/)?.[1];
      const requestSeq = msg.match(/request=(\d+)/)?.[1];
      
      if (logMap[`grab_${requestSeq}`]) {
        issues.push({
          storage: storageSeq,
          request: requestSeq,
          message: msg,
          concern: 'Possible stale description (buffered viewport with URL mismatch)'
        });
      }
    }
  }
  
  return issues;
}
```

### Bash: Find URL Mismatches

```bash
#!/bin/bash

# Extract debugLog array from manifest
jq '.debugLog[] | select(.message | contains("urlMatch=false"))' flow-manifest.json | \
  while read line; do
    # Extract request sequence
    request=$(echo "$line" | grep -o '#[0-9]\+' | head -1 | tr -d '#')
    echo "Request #$request has URL mismatch (buffered viewport doesn't match settled page)"
    
    # Find the stored entry for this request
    jq ".debugLog[] | select(.message | contains(\"request=$request\"))" flow-manifest.json
  done
```

## Analysis Scripts

### Python: Full Trace Analysis

```python
#!/usr/bin/env python3

import json
import sys
from collections import defaultdict
from datetime import datetime

def analyze_jshotz_logs(manifest_path):
    """Complete analysis of JShotz capture pipeline."""
    
    with open(manifest_path, 'r') as f:
        manifest = json.load(f)
    
    debug_log = manifest.get('debugLog', [])
    captures = manifest.get('captures', [])
    
    print(f"\n{'='*60}")
    print(f"JShotz Session Analysis")
    print(f"{'='*60}\n")
    
    # Statistics
    print(f"Total log entries: {len(debug_log)}")
    print(f"Total stored captures: {len(captures)}\n")
    
    # Count by event type
    event_counts = defaultdict(int)
    for entry in debug_log:
        msg = entry['message']
        event = msg.split()[0] if msg else 'UNKNOWN'
        event_counts[event] += 1
    
    print("Event Distribution:")
    for event, count in sorted(event_counts.items(), key=lambda x: -x[1])[:15]:
        print(f"  {event:30s}: {count:4d}")
    
    print(f"\n{'='*60}\n")
    
    # Find issues
    issues = analyze_issues(debug_log, captures)
    print(f"Issues Found: {len(issues)}\n")
    for i, issue in enumerate(issues, 1):
        print(f"{i}. {issue['type']}: {issue['description']}")
        if 'evidence' in issue:
            print(f"   Evidence: {issue['evidence']}")
        print()
    
    # Request -> Storage mapping
    print(f"{'='*60}\n")
    print("Request to Storage Mapping:\n")
    
    request_to_storage = {}
    for entry in debug_log:
        if 'CAPTURE_STORED' in entry['message']:
            msg = entry['message']
            try:
                parts = msg.split()
                stored = int(parts[1].lstrip('#'))
                request = int(msg.split('request=')[1].split()[0])
                request_to_storage[request] = stored
            except (ValueError, IndexError):
                continue
    
    for req, storage in sorted(request_to_storage.items())[:10]:
        print(f"  Request #{req:3d} → Storage #{storage:3d}")
    
    if len(request_to_storage) > 10:
        print(f"  ... and {len(request_to_storage) - 10} more")

def analyze_issues(debug_log, captures):
    """Detect common issues in logs."""
    
    issues = []
    
    # Check for URL mismatches
    mismatches = []
    for entry in debug_log:
        if 'urlMatch=false' in entry.get('message', ''):
            mismatches.append(entry)
    
    if mismatches:
        issues.append({
            'type': 'URL Mismatch',
            'description': f'Found {len(mismatches)} buffered viewport captures with URL mismatches',
            'evidence': mismatches[0]['message']
        })
    
    # Check for skipped captures
    skipped = []
    for entry in debug_log:
        msg = entry.get('message', '')
        if 'CAPTURE_SKIPPED_STALE' in msg:
            skipped.append(entry)
    
    if skipped:
        issues.append({
            'type': 'Skipped Stale Captures',
            'description': f'Found {len(skipped)} captures rejected as stale (page navigated)',
            'evidence': skipped[0]['message']
        })
    
    # Check for duplicate skips
    duplicates = []
    for entry in debug_log:
        if 'SKIP (duplicate)' in entry.get('message', ''):
            duplicates.append(entry)
    
    if duplicates:
        issues.append({
            'type': 'Duplicate Frames',
            'description': f'Found {len(duplicates)} frames skipped as duplicates',
            'evidence': duplicates[0]['message']
        })
    
    # Check for file save failures
    failures = []
    for entry in debug_log:
        if 'FILE_SAVE status=failed' in entry.get('message', ''):
            failures.append(entry)
    
    if failures:
        issues.append({
            'type': 'File Save Failures',
            'description': f'Found {len(failures)} failed file writes',
            'evidence': failures[0]['message']
        })
    
    # Check request-to-storage coverage
    total_requests = 0
    stored_count = 0
    for entry in debug_log:
        if 'CAPTURE_REQUEST' in entry.get('message', ''):
            total_requests += 1
        if 'CAPTURE_STORED' in entry.get('message', ''):
            stored_count += 1
    
    if total_requests > 0 and stored_count < total_requests:
        issues.append({
            'type': 'Coverage Gap',
            'description': f'Only {stored_count}/{total_requests} capture requests resulted in stored screenshots',
            'evidence': f'Loss rate: {100 * (1 - stored_count/total_requests):.1f}%'
        })
    
    return issues

if __name__ == '__main__':
    if len(sys.argv) < 2:
        print("Usage: python analyze_logs.py <path-to-flow-manifest.json>")
        sys.exit(1)
    
    analyze_jshotz_logs(sys.argv[1])
```

### JavaScript: Detailed Request Trace

```javascript
/**
 * Trace a single capture request from creation through storage
 * Usage: traceRequest(manifest, 42)
 */
function traceRequest(manifest, requestId) {
  const debugLog = manifest.debugLog || [];
  const requestSeq = String(requestId).padStart(3, '0');
  
  console.log(`\nTracing Request #${requestId}:\n`);
  
  const trace = debugLog
    .filter(entry => entry.message.includes(`#${requestId}`))
    .sort((a, b) => a.timestamp - b.timestamp);
  
  if (trace.length === 0) {
    console.log(`No log entries found for request #${requestId}`);
    return;
  }
  
  // Timeline
  for (const entry of trace) {
    const time = new Date(entry.timestamp).toLocaleTimeString();
    const msg = entry.message;
    
    // Highlight key events
    if (msg.includes('CAPTURE_REQUEST')) console.log(`[${time}] 📥 CAPTURE_REQUEST: ${msg}`);
    else if (msg.includes('BUFFER_VIEWPORT')) console.log(`[${time}] 📷 BUFFER_VIEWPORT: ${msg}`);
    else if (msg.includes('PERFORM_CAPTURE')) console.log(`[${time}] ⚙️ PERFORM_CAPTURE: ${msg}`);
    else if (msg.includes('GRAB_PNG')) console.log(`[${time}] 🎬 GRAB_PNG: ${msg}`);
    else if (msg.includes('PERSIST_CAPTURE')) console.log(`[${time}] 💾 PERSIST_CAPTURE: ${msg}`);
    else if (msg.includes('CAPTURE_STORED')) console.log(`[${time}] ✅ CAPTURE_STORED: ${msg}`);
    else console.log(`[${time}]    ${msg}`);
  }
  
  // Summary
  console.log('\nSummary:');
  
  const captureRequest = trace.find(e => e.message.includes('CAPTURE_REQUEST'));
  if (captureRequest) {
    const reason = captureRequest.message.match(/reason=(\S+)/)?.[1];
    const label = captureRequest.message.match(/label="([^"]+)"/)?.[1] || '(none)';
    const expectedUrl = captureRequest.message.match(/expectedUrl=(\S+)/)?.[1];
    console.log(`  Reason: ${reason}`);
    console.log(`  Label: ${label}`);
    console.log(`  Expected URL: ${expectedUrl}`);
  }
  
  const grabPng = trace.find(e => e.message.includes('GRAB_PNG'));
  if (grabPng) {
    const source = grabPng.message.match(/source=(\S+)/)?.[1];
    const urlMatch = grabPng.message.includes('urlMatch=true');
    console.log(`  Frame Source: ${source}`);
    console.log(`  URL Match: ${urlMatch ? '✓ yes' : '✗ no (potential stale description)'}`);
  }
  
  const stored = trace.find(e => e.message.includes('CAPTURE_STORED'));
  if (stored) {
    const storageSeq = stored.message.match(/#(\d+)/)?.[1];
    const title = stored.message.match(/title=(\S+)/)?.[1];
    const url = stored.message.match(/url=(\S+)/)?.[1];
    console.log(`  Stored as Screenshot #${storageSeq}`);
    console.log(`  Title: ${title}`);
    console.log(`  URL: ${url}`);
  }
  
  console.log();
}
```

### SQL: Query Logs from Database

```sql
-- If logs are stored in SQLite database:

-- All captures with mismatched URLs
SELECT 
  request_sequence,
  storage_sequence,
  source,
  url_match,
  reason,
  label,
  title,
  url
FROM captures
WHERE url_match = false
ORDER BY storage_sequence;

-- Duplicate frames analysis
SELECT 
  frame_hash,
  COUNT(*) as count,
  MIN(storage_sequence) as first_seq,
  MAX(storage_sequence) as last_seq
FROM captures
GROUP BY frame_hash
HAVING COUNT(*) > 1
ORDER BY count DESC;

-- Request coverage
SELECT 
  COUNT(DISTINCT request_sequence) as total_requests,
  COUNT(DISTINCT storage_sequence) as stored_count,
  ROUND(100.0 * COUNT(DISTINCT storage_sequence) / COUNT(DISTINCT request_sequence), 1) as coverage_percent
FROM captures;

-- Skipped captures
SELECT 
  log_message,
  timestamp
FROM debug_log
WHERE log_message LIKE '%CAPTURE_SKIPPED%'
OR log_message LIKE '%SKIP (duplicate)%'
ORDER BY timestamp;
```

## Visualization

### Matplotlib: Capture Timeline

```python
import json
import matplotlib.pyplot as plt
from datetime import datetime

def plot_capture_timeline(manifest_path):
    """Visualize capture requests and storage events over time."""
    
    with open(manifest_path) as f:
        manifest = json.load(f)
    
    debug_log = manifest['debugLog']
    
    # Extract timestamps and events
    requests = []
    stores = []
    skipped = []
    
    for entry in debug_log:
        ts = entry['timestamp'] / 1000  # Convert to seconds
        msg = entry['message']
        
        if 'CAPTURE_REQUEST' in msg:
            requests.append(ts)
        elif 'CAPTURE_STORED' in msg:
            stores.append(ts)
        elif 'CAPTURE_SKIPPED' in msg or 'SKIP (duplicate)' in msg:
            skipped.append(ts)
    
    # Plot
    fig, ax = plt.subplots(figsize=(12, 6))
    
    ax.scatter(requests, [1]*len(requests), alpha=0.6, s=100, label='Requests', color='blue')
    ax.scatter(stores, [2]*len(stores), alpha=0.6, s=100, label='Stored', color='green')
    ax.scatter(skipped, [1.5]*len(skipped), alpha=0.6, s=100, label='Skipped', color='red', marker='x')
    
    ax.set_ylim(0.8, 2.2)
    ax.set_yticks([1, 1.5, 2])
    ax.set_yticklabels(['Request', 'Skipped', 'Stored'])
    ax.set_xlabel('Time (seconds from start)')
    ax.set_title('JShotz Capture Timeline')
    ax.legend()
    ax.grid(True, alpha=0.3)
    
    plt.tight_layout()
    plt.savefig('capture_timeline.png', dpi=100)
    print(f"Saved to capture_timeline.png")

plot_capture_timeline('flow-manifest.json')
```

## Integration Examples

### React Component: Display Log Analysis

```jsx
import React, { useEffect, useState } from 'react';

function LogAnalyzer({ manifestFile }) {
  const [analysis, setAnalysis] = useState(null);
  
  useEffect(() => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const manifest = JSON.parse(e.target.result);
      const debugLog = manifest.debugLog || [];
      
      const issues = {
        urlMismatches: debugLog.filter(l => l.message.includes('urlMatch=false')).length,
        staleCapturesSkipped: debugLog.filter(l => l.message.includes('CAPTURE_SKIPPED_STALE')).length,
        duplicatesSkipped: debugLog.filter(l => l.message.includes('SKIP (duplicate)')).length,
        fileSaveFailures: debugLog.filter(l => l.message.includes('FILE_SAVE status=failed')).length
      };
      
      setAnalysis(issues);
    };
    reader.readAsText(manifestFile);
  }, [manifestFile]);
  
  if (!analysis) return <div>Loading...</div>;
  
  return (
    <div className="log-analyzer">
      <h2>JShotz Log Analysis</h2>
      <div className="issues">
        <div className={analysis.urlMismatches > 0 ? 'issue-warning' : 'issue-ok'}>
          URL Mismatches: {analysis.urlMismatches}
        </div>
        <div className={analysis.staleCapturesSkipped > 0 ? 'issue-warning' : 'issue-ok'}>
          Stale Captures: {analysis.staleCapturesSkipped}
        </div>
        <div className={analysis.duplicatesSkipped > 0 ? 'issue-warning' : 'issue-ok'}>
          Duplicates: {analysis.duplicatesSkipped}
        </div>
        <div className={analysis.fileSaveFailures > 0 ? 'issue-error' : 'issue-ok'}>
          File Failures: {analysis.fileSaveFailures}
        </div>
      </div>
    </div>
  );
}

export default LogAnalyzer;
```

---

*For more information, see [LOGGING_QUICK_REFERENCE.md](LOGGING_QUICK_REFERENCE.md) and the complete [LOGGING_ENHANCEMENTS.md](LOGGING_ENHANCEMENTS.md)*
