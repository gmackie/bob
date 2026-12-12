# Visual evidence for a criterion

Use the real changed surface and a seeded, non-sensitive test account. A build must contain the candidate under review. Record its SHA or local patch identity, app/build ID, platform, viewport or device, OS, and the states exercised. Distinguish local changes from a published build. Avoid test fixtures that skip the relevant behavior.

- Reproduce the reported problem first when feasible. For static changes, capture the relevant result and inspect the image at usable resolution. Choose the smallest supported screen or another risky size and check clipping, text scaling, contrast, safe areas and focus as applicable.
- For motion and interactive changes, start recording before the gesture, exercise the entire path including return or cancellation, then stop. Review the actual clip, including intermediate frames. Look for jumping layouts, missed input, flicker and stuck progress. Capture key stills for comparison. Exercise reduced motion or keyboard behavior when relevant.
- For example, verify a filter drawer by recording open, choose, apply and dismiss. Check both edges through the slide, the count and filtered rows after apply, and whether focus returns. A still of the final frame leaves the transition unproven.

## Capture paths

Follow the host's permissions and device policy. In T3, use the device panel through `device_list` and `device_open` with the Simlock fleet. Use the returned bound command to open the app first, then for interaction and recording. Consult its help for recording options. Use `device_screenshot` for inspection. Follow any fleet fallback and error guidance and release only your own lease when done. Use Preflight for mobile builds. Do not bypass device controls.

For authorized browser work in T3 start with `preview_status`, use the shared browser and snapshot locators, and capture with available recording and screenshot tools. When browser interaction is outside the assignment, inspect artifacts produced by the project's authorized UI tests instead. If no suitable capture is available, state the gap. A DOM snapshot is insufficient visual evidence.

Store evidence outside version control. Use private artifact storage or an approved local location. Review for tokens, notifications, personal data and unrelated content before sharing. Recapture or redact unsafe frames. Link the exact image and video with criterion ID, observation and relevant timestamps. Identify missing coverage explicitly.
