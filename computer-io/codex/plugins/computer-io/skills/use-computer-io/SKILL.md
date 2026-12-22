---
name: use-computer-io
description: Use Computer IO by default when the user explicitly requests Windows UI control, including through an app mention from computer-io@computer-io-local.
---

# Computer IO

For explicitly requested Windows UI control, use `mcp__computer_io__js` with the persistent `sky` and `nodeRepl` bindings. This runtime is separate from Computer Use and Chrome IO. A `plugin://computer-io@computer-io-local?app=...` mention selects both this tool and the named program for the current request. Decode its app query value once. For a `process:` ID, match the path after the prefix against `window.app` case-insensitively.

**To open or show a document in foreground Chrome when given a site and topic but no direct link, start with** `nodeRepl.write(await sky.find_on_site({site:domain,query,include_screenshot:true}))`. Use the actual hostname or HTTP(S) URL for `domain`, not the site's display name, and the topic for `query`. The method selects and activates the sole main Chrome window, searches in a new tab using Windows keyboard input and accessibility, and opens the observed match. If the request specifies a known window or several main Chrome windows are open, pass the selected `window` record. If given the exact document URL, open it directly.

Use `include_screenshot:true` for visual confirmation. On success it emits a crop of the verified heading and body as a separate image block in the same call. Omit the flag for text-only tasks. In `functions.exec`, forward each returned image block `c` with `image(c)` and each text block with `text(c.text)`.

`found` confirms the matching section is visible and returns `window` with its current title, `url`, the document `title`, `heading`, and `excerpt`. On `review`, use `window`, `url`, `title`, `reason`, and any `candidates` to decide what to inspect next before repeating input. The method leaves the new tab open.

**Batch authorized actions through the next decision or approval, including the check that the last action worked.** Await one Windows operation at a time. Use JavaScript branches for predictable states and reuse functions between calls. When a result is unexpected, stop the sequence and show the evidence needed to decide. Check what happened before repeating an action with an unknown outcome.

When you know how to check a result, **keep the input, any local wait for the expected state, and the relevant observation in the same JS call.** Prefer an observable control, pixel, or visual condition over a guessed fixed delay. Return the matching UI element, relevant UI text, or a screenshot for the next decision.

## Choose and observe a window for other actions

- Use `await sky.list_windows()` to locate the specific window by title and app. Pass its full record as `window`. Dialogs have separate records. Refresh with `sky.get_window({id, app})` using the window's own fields. For an app that needs launching, use `sky.list_apps()`, `sky.launch_app({app})` with the catalogue ID or absolute local executable path, then locate its actual window.
- For taskbars, use `await sky.list_windows({include_taskbar:true})` (default `false`) and filter by `window.taskbar`: `'primary'` or `'secondary'`. After opening hidden icons, list again with the same flag for `'overflow'`. On these windows, use `await sky.get_window_state({window})` and click or drag using visible window-relative points from the fresh screenshot without activation. Use `sky.click({window,x,y})` for a left click or add `mouse_button:'right'` for a right click.
- Read controls with `await sky.get_window_state({window, include_text:true, include_screenshot:false})`. Use `nodeRepl.write` for the relevant part of `accessibility.tree` or `accessibility.elements`. Each element has an index, role, name, automationId, enabled, focused, password, bounds, and a value when supported. Check `truncated` before inferring absence.
- `await sky.get_window_state({window})` emits a PNG and returns it in `screenshots[0]`. Use `region:{x,y,width,height}` to see just part of the window, or `emit:false` for an intermediate observation. To display that image later use `await nodeRepl.emitImage(image.url)`. Only explicit writes and emitted images are returned.

## Watch a changing window while working

For a known condition, prefer the local waits below. When a visual result could change during reasoning or require repeated screenshots, start `await nodeRepl.watch({window,region,max_frames:1})` before the action. Focus `region` on the result and exclude animation: the watch detects visual changes without judging their relevance. Omit `region` for the whole window. The call captures the baseline and returns as observation starts. `interval_ms` sets the minimum spacing between deliveries.

- **Local delivery (`status.delivery === "local"`):** Each changed PNG is attached automatically, once, to the current or next successful `js` result. After the action, end the call with `await nodeRepl.waitForWatch()` when you need the first changed frame in that result. It waits for the first delivery or stop. Local delivery cannot interrupt inference.
- **Live delivery (optional live launcher or connected live host):** Changed PNGs arrive as separate tool results, even between calls. An observation may interrupt inference and resume it in the same conversation, preserving the REPL, watch and remaining limits without cancelling running tools. If batching independent work in `functions.exec`, yield near the first expected change when useful and collect the cell's result with `functions.wait` before assuming completion.

The watch runs independently of input and does not replace your foreground screenshot ID. Use `await nodeRepl.watchStatus()` to check `running`, `sent`, and any `error`. Verify the preceding action before repeating input: a change is not proof of success. End the watch with `await nodeRepl.stopWatch()` when done. Manual interruption ends the watch. Defaults: `duration_ms:10000`, `interval_ms:150`, `max_frames:3`. A new watch replaces the previous one.

## Repeat visual steps locally

For controls without accessibility elements, inspect the first occurrence and identify stable points on the controls, not the animated background. Use `await sky.read_pixels({window,points:[{x,y}]})` for live RGB numbers in point order (0xRRGGBB). Pass `screenshotId:image.id` to sample the stored image instead. Use window coordinates even for cropped images.

Use `await sky.wait_for_pixels({window,points,match:colors=>colors[0]===expected,timeout_ms:5000})` to detect a known state without fixed sleeps. The synchronous predicate must return a boolean. Group possible states in one check. Reuse the verified sequence in a loop within the same JS call, checking the expected state before each action. Return progress and a crop when a new decision is needed. Set the outer timeout for the whole batch.

## Act and verify

- Prefer an exact `target` using one or more of `name`, `role`, `automationId`. Use `sky.click({window,target})`, `sky.set_value({window,target,value})`, or `sky.perform_secondary_action({window,target,action})` with Expand, Collapse, Toggle, Select, Focus or ScrollIntoView. To disambiguate, replace `target` with `element_index` from the latest observation. Refresh indices after a new text observation, element wait, activation or input.
- Wait locally with `await sky.wait_for({window,target,state:"enabled",timeout_ms:5000})`. Use `visible` (default) to read a result or `gone` to confirm disappearance. A wait returns the matching element or null for disappearance.
- Bring the selected app window forward yourself with `await sky.activate_window({window})` before physical input. Then get a fresh observation and confirm focus or coordinates. For typing into a known control, request `Focus` on it first. If activation fails, check the window list for a dialog before asking for help. Use `sky.press_key({window,key})` for a chord and `sky.type_text({window,text})` for literal input.
- For coordinates use `sky.click({window,x,y,screenshotId})` with optional `mouse_button` and `click_count`, `sky.scroll({window,x,y,scrollX,scrollY,screenshotId})`, or `sky.drag({window,from_x,from_y,to_x,to_y,screenshotId})`. One wheel notch is 120; positive moves right or down.
- Use the same-window drag above to reorder taskbar icons. To drop in another window, keep the source app in front and the destination visible. Capture both windows afresh. Both endpoints must be unobscured, but the path may cross other windows. Pass the destination window record as `to_window` and measure `to_x,to_y` from that window. Keep `from_x,from_y,screenshotId` relative to the source. Supply the optional destination `toScreenshotId` only with `to_window`.
- A successful drag sends input and invalidates both windows' screenshot IDs and element indices for input. Inspect the result to confirm the app accepted the drop.
- To check visual feedback, retain the latest pre-input screenshot ID (capture a baseline before input if needed). After input, use `await sky.wait_for_change({window,after_id:image.id})`, optionally passing `region:{x,y,width,height}`, `timeout_ms` and `emit:false`. It returns the changed rectangle as a new screenshot (the full image on resize). Add `originX` and `originY` to points read from a crop. Coordinates are physical window pixels. Only the latest image ID is current; after input or activation it is valid only as a comparison baseline. Use a change as a cue to inspect the expected result, not as proof of success.

The outer JS budget defaults to 30 seconds; each wait defaults to 5 seconds. Stop on user cancellation (Esc). Use `mcp__computer_io__js_reset` to interrupt and discard this conversation's runtime, not to undo an action or close apps.
