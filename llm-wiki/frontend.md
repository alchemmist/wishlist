# Browser state and regression boundaries

[Controller](../static/app.js) · [Markup](../static/index.html) · [Styles](../static/style.css) · [Browser tests](../tests/e2e/wishlist.spec.js) · [Server constraints](architecture.md)

## Composer and drafts

Keep the desktop card alignment, equal Files/Paste halves, inline title/price/description and accessible actions. Do not rely on DOM named properties such as `form.title`. At ≤600px the shared form moves into an 88dvh native sheet; opening focuses the header rather than forcing the keyboard. Dismissal preserves the draft until reload; explicit Cancel discards and ignores late clipboard/picker results. Test 320px, touch without hover, Escape and reduced motion. Mobile cards use a contained 16:9 gallery row, not the superseded square layout.

Enter or + turns a link into a badge. Check editing/removal, Backspace in an empty input, valid uncommitted links on save, multiline paste over a selection, and retention of invalid input. Keep link errors in the activity island. Validate MIME before thumbnail creation. Paste button access must be explicit; keyboard paste uses the event. Mock clipboard in tests.

## Save and retries

- Stable create and photo UUIDs cover a lost response. Start all pending uploads without an application worker cap; Stop aborts browser requests and preserves files for retry, not rollback. Reconcile persisted IDs before [gallery replacement](images.md#gallery-contract). Keep drafts on errors.
- Metadata-only edits (including the 13-photo regression) issue one item PATCH, no uploads, gallery writes or list/account reload. `updateSavedCard` updates the relevant card. Reorder photos by drag, touch or keyboard; first is cover.
- `#save-progress` floats left on desktop and at the top on mobile with expandable details. Keep decorative area click-through, controls interactive. Active save shows progress and Stop, then check/autohide. Transient `showNotice` messages must not replace active progress. No permanent success banners.

## Gallery loading

[preloadPhoto](../static/photos.js) shares promises by URL, promotes existing work, retries errors and trims settled entries toward 128. Four concurrent preview jobs are **not** upload workers. Prioritize the first three covers and explicit slides over nearby (600px observer margin) and idle warming. Do not let stale generation results or a synthetic stationary WebKit pointer move override keyboard selection. Test arrows while loading, hover zones, swipe vs accidental click, failures and Retry.

## Full uncropped zoom

[medium-zoom](../static/vendor/zoom.js) clones geometry: `prepareZoomSource` and `restoreZoomSource` temporarily provide intrinsic proportions without moving the card. With optimized previews fetch the selected master on demand, then restore the preview. Check portrait and landscape edge markers, not just successful loading.

Wait for load before decode: Firefox could decode the previous bitmap after a source swap. Check connection, source and pending generation. Escape cancels delayed opening and clears feedback, not necessarily the fetch. `zoomLoadingRequests` scopes indicators per figure; race two galleries and ensure stale completion neither clears a newer indicator nor leaves Loading original stuck. Enter must target the selected photo.

## Saved lists and order

Saved wishlists (issue #1): browsing bookmarks is the second signed-in profile
menu entry, immediately after My wishlist in visual and keyboard order. Names
use textContent and links encode usernames. Loading, empty, error, and Retry
states stay within the list; public viewing does not depend on bookmark loading.

On desktop, hover, focus, click, or an arrow key opens a flyout beside the profile
menu. A cancellable pointer-leave delay permits diagonal movement into the list.
ArrowRight returns focus to the entry; Escape closes the profile menu. Short
lists use natural height. Long lists scroll at about eight 44px rows, capped by
available viewport space. Both surfaces share a shadow token.

On mobile, Saved wishlists closes the profile menu and opens a native bottom
sheet. The list scrolls internally while its close button remains reachable.
Close, Escape, and backdrop dismissal return focus to the profile control.
Both two-entry and twenty-entry lists are covered in mobile browser tests.

The current-wishlist action is separate and icon-only at all widths, with an
accessible name, pressed state, and hover/keyboard-focus tooltip. On desktop it
is centered with the wordmark and aligned to the gift-list edge. On mobile it is
a round control in the shared bottom action area beside Add when both are
present. Add remains owner-only; friends' pages never expose the editor action.

Failed writes preserve the previous toggle state. After a successful DELETE,
the matching link is removed locally before refreshing, preserving other links
even if the follow-up GET fails. A two-bookmark regression verifies this case.
The shared notice timer is cleared when loading or rebinding a wishlist, so an
earlier load cannot erase the next success message. A Playwright clock test
verifies the full three-second lifetime. Stale JSON guards protect list loads.
The mobile saved-list sheet shares the editor's `sheet-rise` entrance (160ms,
cubic-bezier(.2,.8,.2,1)) on every open, including reopening from the profile.
The shared rule applies only with no reduced-motion preference. The desktop
flyout has no entrance animation. Motion tests cover repeated opens and reduced
motion; scrolling geometry is measured after the entrance finishes.

Reservation switches update optimistically on authenticated clicks or guest name confirmation. Duplicate submissions are blocked while the POST is pending. On success only the card changes; on failure the previous switch state returns with an error message.

Owners can drag the six-dot handle or focus it and press Up/Down to reorder gifts. Pointer cancellation or Escape discards the drag. The order endpoint checks ownership and compares the previous order under the write lock; a stale list is refreshed rather than overwriting another edit. Both databases use the existing item position column.

### Archived view (issue #8)

The archive box sits between Edit and Delete and becomes a restore arrow on archived cards. Owners switch between Wishlist and Archived using the same snapshot. Active order follows the DOM after drag or keyboard reordering. The archive reuses the gallery and editor, replaces booking controls with a local date, and hides Add and reorder controls. Metadata saves update the cached card without a list reload.

While the order request is pending the archive switch is disabled. Switching edits in either view protects unfinished drafts; restoring the wish currently being edited requires explicit consent to discard that edit. If another session moved an item, its metadata response determines cache membership and counts.
