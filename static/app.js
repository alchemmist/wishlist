import {orderHandle} from './order.js';
import mediumZoom from './vendor/zoom.js';
import {preloadPhoto, warmGallery, forgetGallery} from './photos.js';
import {tracedFetch as fetch, beginSpan, pageSpan, routeOf, traceHeader, rememberRequest} from './telemetry.js';

const $ = selector => document.querySelector(selector);
const form = $('#composer');
const field = name => form.elements.namedItem(name);
let username;
try { username = decodeURIComponent(location.pathname.replace(/^\//, '').replace(/\/$/, '')); }
catch { username = ''; }
let zoom, current;
let composerPhotos = [];
let progressTimers = [];
let composerLinks = [];
let saveController = null;
let clipboardBusy = false, composerRevision = 0;
let draggedPhoto = null;
let zoomOpening = false, closeZoomWhenReady = false;
let composerRequestId;
let composerBusy = false;
let reservationBusy = false;
let accountRequest = Promise.resolve(undefined);
let loadVersion = 0;

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function service(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (!['http:', 'https:'].includes(parsed.protocol)) return null;
  const host = parsed.hostname.toLowerCase();
  const matches = domain => host === domain || host.endsWith('.' + domain);
  if (matches('market.yandex.ru')) return {label: 'Yandex Market', kind: 'market'};
  if (matches('wildberries.ru')) return {label: 'Wildberries', kind: 'wb'};
  if (matches('ozon.ru')) return {label: 'Ozon', kind: 'ozon'};
  return {label: host, kind: 'web'};
}
// medium-zoom measures its source box, not object-fit's visible image. Give it
// an intrinsic-ratio box for the duration of the zoom; the absolute card image
// cannot reflow the card. Restore its cover geometry before returning focus.
const zoomSourceStyles = new WeakMap();
function prepareZoomSource(image) {
  if (!image.naturalWidth || !image.naturalHeight) return;
  zoomSourceStyles.set(image, image.getAttribute('style'));
  const box = image.getBoundingClientRect();
  const natural = zoomSourceSizes.get(image) || {width: image.naturalWidth, height: image.naturalHeight};
  const scale = Math.min(box.width / natural.width, box.height / natural.height);
  const width = natural.width * scale, height = natural.height * scale;
  const left = image.offsetLeft + (box.width - width) / 2;
  const top = image.offsetTop + (box.height - height) / 2;
  Object.assign(image.style, {width: width + 'px', height: height + 'px',
    left: left + 'px', top: top + 'px', right: 'auto', bottom: 'auto', objectFit: 'contain'});
}
function restoreZoomSource(image) {
  if (!zoomSourceStyles.has(image)) return;
  const style = zoomSourceStyles.get(image);
  if (style === null) image.removeAttribute('style');
  else image.setAttribute('style', style);
  zoomSourceStyles.delete(image);
}
let pendingZoom = 0;
const zoomSourceSizes = new WeakMap(), zoomLoadingRequests = new WeakMap();
async function decodedPhoto(image) {
  // Firefox may resolve decode() for the previous bitmap during a src change.
  if (!image.complete) await new Promise((resolve, reject) => {
    const done = event => {
      image.removeEventListener('load', done); image.removeEventListener('error', done);
      if (event.type === 'load') resolve(); else reject(new Error('Photo unavailable'));
    };
    image.addEventListener('load', done); image.addEventListener('error', done);
  });
  await image.decode();
}
async function openPhotoZoom(image) {
  const request = ++pendingZoom, thumbnail = image.src, original = image.dataset.original || thumbnail;
  try {
    await decodedPhoto(image);
    if (original !== thumbnail) {
      const master = new Image(); zoomLoadingRequests.set(image.parentElement, request); image.parentElement.dataset.zoomLoading = ''; delete image.parentElement.dataset.zoomError;
      master.src = original; await decodedPhoto(master);
      if (request !== pendingZoom || image.src !== thumbnail || image.dataset.original !== original || image.hidden) return;
      zoomSourceSizes.set(image, {width: master.naturalWidth, height: master.naturalHeight});
      image.setAttribute('data-zoom-src', original);
    }
  } catch {
    if (request === pendingZoom && image.src === thumbnail) image.parentElement.dataset.zoomError = '';
    return;
  } finally {
    if (zoomLoadingRequests.get(image.parentElement) === request) {
      delete image.parentElement.dataset.zoomLoading; zoomLoadingRequests.delete(image.parentElement);
    }
  }
  if (request !== pendingZoom || !image.isConnected || image.src !== thumbnail || image.hidden) return;
  zoom.open({target: image});
}
function ensureZoom() {
  if (!zoom) {
    zoom = mediumZoom({background: 'rgba(0,0,0,.7)', margin: innerWidth < 868 ? 25 : 50, scrollOffset: 50});
    zoom.on('open', event => { zoomOpening = true; closeZoomWhenReady = false; document.body.dataset.hcZoomActive = ''; prepareZoomSource(event.target); });
    zoom.on('opened', () => { zoomOpening = false; if (closeZoomWhenReady) zoom.close(); });
    zoom.on('closed', event => { restoreZoomSource(event.target); zoomSourceSizes.delete(event.target); delete document.body.dataset.hcZoomActive; closeZoomWhenReady = false; event.target.focus({preventScroll: true}); });
    addEventListener('resize', () => zoom.update({margin: innerWidth < 868 ? 25 : 50}));
  }
  zoom.detach();
  const images = [...document.querySelectorAll('.product-photo')];
  for (const image of images) {
    image.classList.add('hc-zoom-image');
    image.tabIndex = 0;
    image.setAttribute('role', 'button');
    image.setAttribute('aria-label', 'Enlarge photo: ' + image.alt);
    image.onclick = event => { event.stopPropagation(); openPhotoZoom(image); };
    image.onkeydown = event => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault(); image.parentElement.dispatchEvent(new CustomEvent('gallery-step', {detail: event.key === 'ArrowLeft' ? -1 : 1}));
      }
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openPhotoZoom(image); }
    };
  }
  if (images.length) zoom.attach(images);
}
function card(item, index = 0, authenticated = undefined) {
  const node = el('article', null, 'gift');
  node.dataset.id = item.id;
  const figure = el('div', null, 'drawing');
  const photos = item.photos?.length ? item.photos : item.image ? [{url: item.image}] : [];
  if (photos.length) {
    figure.tabIndex = -1;
    const image = el('img', null, 'product-photo');
    image.alt = item.title; image.decoding = 'async'; image.draggable = false;
    const status = el('span', 'Loading photo…', 'photo-load-status');
    status.setAttribute('role', 'status');
    const retry = el('button', 'Retry photo', 'photo-retry'); retry.type = 'button'; retry.hidden = true;
    figure.append(image, status, retry);
    const coverPriority = index < 3 ? 0 : 1;
    let selection = 0, selected = 0;
    const load = async index => {
      const generation = ++selection; selected = index;
      delete figure.dataset.zoomLoading; delete figure.dataset.zoomError;
      const photo = photos[index];
      const restoreFocus = document.activeElement === image;
      image.hidden = true; if (restoreFocus) figure.focus({preventScroll: true});
      status.hidden = false; status.textContent = 'Loading photo…'; retry.hidden = true;
      figure.setAttribute('aria-busy', 'true');
      try {
        await preloadPhoto(photo.preview || photo.url, index === 0 ? coverPriority : -1);
        if (generation !== selection) return;
        image.src = photo.preview || photo.url;
        image.dataset.original = new URL(photo.url, location.href).href; image.removeAttribute('data-zoom-src');
        await decodedPhoto(image);
        if (generation !== selection) return;
        // Only expose a decoded selected bitmap; never flash the previous src.
        status.hidden = true; image.hidden = false; figure.removeAttribute('aria-busy');
        if (document.activeElement === figure) image.focus({preventScroll: true});
      } catch {
        if (generation !== selection) return;
        figure.removeAttribute('aria-busy'); status.textContent = 'Photo could not load'; retry.hidden = false;
      }
    };
    retry.onclick = event => { event.stopPropagation(); load(selected); };
    warmGallery(figure, photos);
    if (photos.length === 1) load(0);
    if (photos.length > 1) {
      figure.classList.add('photo-story');
      const indicators = el('div', null, 'photo-story-bars');
      indicators.setAttribute('aria-hidden', 'true');
      for (let index = 0; index < photos.length; index++) indicators.append(el('span'));
      let active = -1, touchStart = null, swiped = false, lastMouse = null;
      const show = index => {
        if (zoomOpening || document.body.hasAttribute('data-hc-zoom-active')) return;
        const next = (index + photos.length) % photos.length;
        if (active === next) return;
        indicators.children[active]?.classList.remove('active');
        active = next;
        load(active);
        image.alt = active ? item.title + ' — photo ' + (active + 1) : item.title;
        image.setAttribute('aria-label', 'Enlarge photo: ' + image.alt);
        figure.dataset.photoIndex = active;
        indicators.children[active].classList.add('active');
      };
      figure.onpointermove = event => {
        if (event.pointerType !== 'mouse' || event.target.closest('.photo-retry')) return;
        // Focus/scroll in WebKit can emit a stationary pointermove; do not
        // overwrite a keyboard/swipe selection unless the mouse really moved.
        if (lastMouse && lastMouse.x === event.clientX && lastMouse.y === event.clientY) return;
        lastMouse = {x: event.clientX, y: event.clientY};
        const box = figure.getBoundingClientRect();
        show(Math.max(0, Math.min(photos.length - 1, Math.floor((event.clientX - box.left) / box.width * photos.length))));
      };
      figure.onpointerdown = event => { if (event.pointerType !== 'mouse') { touchStart = event.clientX; swiped = false; } };
      figure.onpointerup = event => {
        if (touchStart === null) return;
        const distance = event.clientX - touchStart; touchStart = null;
        if (Math.abs(distance) > 25) { swiped = true; show(active + (distance < 0 ? 1 : -1)); }
      };
      figure.onpointercancel = () => { touchStart = null; };
      figure.addEventListener('click', event => { if (swiped) { event.preventDefault(); event.stopPropagation(); swiped = false; } }, true);
      figure.addEventListener('gallery-step', event => show(active + event.detail));
      figure.onkeydown = event => {
        if (event.target !== figure) return;
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault(); show(active + (event.key === 'ArrowLeft' ? -1 : 1));
        }
      };
      figure.append(indicators); show(0);
    }
  } else node.classList.add('no-photo');
  const content = el('div', null, 'gift-content');
  const heading = el('h2', item.title);
  const titleRow = el('div', null, 'gift-title'); titleRow.append(heading);
  if (item.mine) {
    const edit = el('button', null, 'edit-item');
    edit.type = 'button'; edit.setAttribute('aria-label', 'Edit ' + item.title);
    edit.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4l10-10-4-4L4 16z"/><path d="m12.5 6.5 4 4"/></svg>';
    edit.onclick = () => { if (!composerBusy) startEdit(item); };
    const remove = el('button', null, 'delete-item');
    remove.type = 'button'; remove.setAttribute('aria-label', 'Delete ' + item.title);
    remove.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"/></svg>';
    remove.onclick = () => deleteGift(item.id);
    if (!item.archived_at) titleRow.append(orderHandle(node, item.title, async (previous, ids) => {
      $('#archived-view').disabled = true;
      try {
        const response = await fetch('/api/wishlists/' + encodeURIComponent(username) + '/order', {
          method: 'PUT', headers: {'content-type': 'application/json'}, body: JSON.stringify({previous, ids})
        });
        if (!response.ok) throw new Error();
      } catch {
        showNotice('Could not confirm the gift order. Refreshing the list.');
        await load();
      } finally { $('#archived-view').disabled = false; }
    }));
    const archive = el('button', null, 'archive-item');
    archive.type = 'button';
    archive.title = item.archived_at ? 'Restore' : 'Archive';
    archive.setAttribute('aria-label', archive.title + ' ' + item.title);
    const icon = item.archived_at
      ? '<path d="M3 10h11a7 7 0 0 1 7 7v2M9 4l-6 6 6 6"/>'
      : '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4"/>';
    archive.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icon}</svg>`;
    archive.onclick = () => toggleArchive(item);
    titleRow.append(edit, archive, remove);
  }
  content.append(titleRow);
  if (item.price) content.append(el('p', item.price, 'gift-price'));
  if (item.description) content.append(el('p', item.description, 'gift-description'));
  const links = el('div', null, 'gift-links');
  for (const url of item.links) {
    const info = service(url);
    if (!info) continue;
    const link = el('a', null, 'link-badge ' + info.kind);
    link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.title = info.label; link.setAttribute('aria-label', info.label);
    if (info.kind === 'web') link.textContent = info.label;
    else {
      const image = el('img'); image.src = '/static/assets/' + info.kind + '.webp'; image.alt = ''; link.append(image);
    }
    links.append(link);
  }
  if (links.childElementCount) content.append(links);
  const control = el('div', null, 'reservation-control');
  if (item.archived_at) {
    const date = new Date(item.archived_at);
    const time = el('time', date.toLocaleDateString(undefined, {dateStyle: 'medium'}), 'archived-date');
    time.dateTime = item.archived_at;
    control.append(time);
    node.append(figure, content, control);
    return node;
  }
  const toggle = el('button', null, 'reservation-switch');
  toggle.type = 'button'; toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-checked', String(item.reserved));
  toggle.setAttribute('aria-label', 'Reservation: ' + item.title);
  toggle.append(el('span', null, 'switch-thumb'));
  if (!item.mine) toggle.onclick = () => { if (!reservationBusy) openReservation(item, toggle, authenticated); };
  else if (!item.reserved) toggle.disabled = true;
  else {
    toggle.removeAttribute('role'); toggle.removeAttribute('aria-checked');
    toggle.dataset.reserved = ''; toggle.setAttribute('aria-label', 'Reservation details: ' + item.title);
    const show = () => {
      hideOwnerTip(); tipAnchor = toggle;
      ownerTip.textContent = 'Reserved by ' + item.reserved_by; ownerTip.hidden = false;
      toggle.setAttribute('aria-describedby', ownerTip.id); placeReserve();
    };
    control.onpointerenter = event => { if (event.pointerType === 'mouse') show(); };
    control.onpointerleave = event => { if (event.pointerType === 'mouse') hideOwnerTip(); };
    toggle.onfocus = show; toggle.onblur = hideOwnerTip; control.onclick = show;
  }
  control.append(toggle, el('span', item.reserved ? 'Reserved' : 'Available', 'reservation-status'));
  node.append(figure, content, control);
  return node;
}
let savedLoadVersion = 0;
async function loadSavedWishlists() {
  const version = ++savedLoadVersion;
  $('#saved-status').textContent = 'Loading saved wishlists…';
  $('#retry-saved').hidden = true;
  try {
    const response = await fetch('/api/saved-wishlists');
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (version !== savedLoadVersion) return;
    $('#saved-list').replaceChildren(...data.wishlists.map(owner => {
      const row = el('li'), link = el('a', owner.name || owner.username);
      link.href = '/' + encodeURIComponent(owner.username);
      if (owner.name && owner.name !== owner.username) link.append(el('span', ' / ' + owner.username));
      row.append(link); return row;
    }));
    $('#saved-status').textContent = data.wishlists.length ? '' : 'No saved wishlists yet. Open a friend’s wishlist and choose Save wishlist.';
  } catch {
    if (version !== savedLoadVersion) return;
    $('#saved-status').textContent = 'Could not load saved wishlists. Please try again.';
    $('#retry-saved').hidden = false;
  }
}
$('#retry-saved').onclick = loadSavedWishlists;
let savedHoverTimer;
function positionSavedFlyout() {
  const entry = $('.saved-menu-entry');
  if (!entry || phone.matches) return;
  const box = entry.getBoundingClientRect();
  $('#saved-wishlists').style.setProperty('--saved-max-height', Math.max(44, Math.min(8 * 44 + 12, box.bottom - 12)) + 'px');
}
function showSavedFlyout() {
  clearTimeout(savedHoverTimer);
  if (phone.matches) return;
  positionSavedFlyout();
  $('#saved-wishlists').hidden = false;
  $('#open-saved-wishlists').setAttribute('aria-expanded', 'true');
}
function closeSavedLists({restoreFocus = false} = {}) {
  clearTimeout(savedHoverTimer);
  const sheet = $('#saved-sheet');
  if (sheet.open) sheet.close();
  $('.saved-menu-entry')?.append($('#saved-wishlists'));
  $('#saved-wishlists').hidden = true;
  $('#open-saved-wishlists')?.setAttribute('aria-expanded', 'false');
  if (restoreFocus) $('.account-avatar')?.focus();
}
$('#close-saved-sheet').onclick = () => closeSavedLists({restoreFocus: true});
$('#saved-sheet').oncancel = event => { event.preventDefault(); closeSavedLists({restoreFocus: true}); };
$('#saved-sheet').onclick = event => {
  if (event.target !== event.currentTarget) return;
  const box = event.currentTarget.getBoundingClientRect();
  if (event.clientY < box.top || event.clientX < box.left || event.clientX > box.right || event.clientY > box.bottom) closeSavedLists({restoreFocus: true});
};
let savedNoticeTimer;
function clearSavedNotice() {
  clearTimeout(savedNoticeTimer);
  savedNoticeTimer = undefined;
  $('#save-wishlist-status').textContent = '';
}
function setWishlistSaving(data) {
  clearSavedNotice();
  const button = $('#save-wishlist');
  $('#wishlist-actions').hidden = !data.can_save;
  button.disabled = false;
  const update = () => {
    const label = data.saved ? 'Remove from saved' : 'Save wishlist';
    $('#save-wishlist-tooltip').textContent = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', String(data.saved));
  };
  update();
  button.onclick = async () => {
    clearSavedNotice();
    button.disabled = true;
    $('#save-wishlist-status').textContent = data.saved ? 'Removing…' : 'Saving…';
    try {
      const response = await fetch('/api/saved-wishlists/' + encodeURIComponent(data.owner.username), {method: data.saved ? 'DELETE' : 'PUT'});
      if (!response.ok) throw new Error();
      data.saved = (await response.json()).saved;
      if (!data.saved) {
        const removedHref = '/' + encodeURIComponent(data.owner.username);
        for (const link of document.querySelectorAll('#saved-list a')) {
          if (link.getAttribute('href') === removedHref) link.closest('li').remove();
        }
      }
      update();
      $('#save-wishlist-status').textContent = data.saved ? 'Wishlist saved.' : 'Removed from saved.';
      savedNoticeTimer = setTimeout(clearSavedNotice, 3000);
      void loadSavedWishlists();
      if (data.saved) void suggestTelegram();
      else $('#telegram-tip').hidden = true;
    } catch { $('#save-wishlist-status').textContent = 'Could not update saved wishlists. Please try again.'; }
    finally { button.disabled = false; }
  };
}
function setAccount(user) {
  closeSavedLists();
  document.body.append($('#saved-wishlists'));
  if (user) void loadSavedWishlists();
  else { ++savedLoadVersion; $('#saved-list').replaceChildren(); }

  const homeSignIn = $('#home-signin');
  if (!user) {
    if (!username) {
      $('#account-slot').replaceChildren();
      homeSignIn.hidden = false;
      return;
    }
    homeSignIn.hidden = true;
    const link = el('a', 'Sign in', 'account-link'); link.href = '/login';
    $('#account-slot').replaceChildren(link); return;
  }
  homeSignIn.hidden = true;
  const menu = el('div', null, 'account-menu');
  const options = el('div', null, 'account-options'); options.hidden = true;
  const ownList = el('a', 'My wishlist'); ownList.href = '/' + encodeURIComponent(user.username);
  const savedEntry = el('div', null, 'saved-menu-entry');
  const savedButton = el('button', 'Saved wishlists'); savedButton.type = 'button';
  savedButton.id = 'open-saved-wishlists';
  savedButton.setAttribute('aria-expanded', 'false');
  savedButton.setAttribute('aria-controls', 'saved-wishlists');
  savedButton.onclick = event => {
    const panel = $('#saved-wishlists');
    if (phone.matches) {
      options.hidden = true; avatar.setAttribute('aria-expanded', 'false');
      $('#saved-sheet').append(panel); panel.hidden = false;
      $('#saved-sheet').showModal(); $('#close-saved-sheet').focus();
    } else {
      showSavedFlyout();
      if (event.detail === 0) panel.querySelector('a, button:not([hidden])')?.focus();
    }
    savedButton.setAttribute('aria-expanded', String(!panel.hidden));
  };
  savedEntry.append(savedButton, $('#saved-wishlists'));
  savedEntry.onpointerenter = event => { if (event.pointerType === 'mouse') showSavedFlyout(); };
  savedEntry.onpointerleave = event => {
    if (!phone.matches && event.pointerType === 'mouse' && !$('#saved-wishlists').contains(document.activeElement) && !savedButton.matches(':focus-visible')) savedHoverTimer = setTimeout(closeSavedLists, 200);
  };
  savedButton.onfocus = showSavedFlyout;
  savedEntry.onfocusout = event => {
    if (!phone.matches && !savedEntry.contains(event.relatedTarget)) closeSavedLists();
  };
  savedButton.onkeydown = event => {
    if (!phone.matches && ['ArrowLeft', 'ArrowRight', 'ArrowDown'].includes(event.key)) {
      event.preventDefault(); showSavedFlyout();
      $('#saved-wishlists').querySelector('a, button:not([hidden])')?.focus();
    }
  };
  savedEntry.querySelector('#saved-wishlists').onkeydown = event => {
    if (!phone.matches && event.key === 'ArrowRight') {
      event.preventDefault(); savedButton.focus(); closeSavedLists();
    }
  };
  const logout = el('button', 'Log out', 'account-logout'); logout.type = 'button';
  logout.onclick = async () => {
    logout.disabled = true;
    try {
      const response = await fetch('/logout', {method: 'POST'});
      if (!response.ok) throw new Error();
      location.href = '/';
    } catch { showNotice('Could not log out. Please try again.'); logout.disabled = false; }
  };
  const avatar = el('button', null, 'account-avatar');
  avatar.type = 'button'; avatar.setAttribute('aria-label', user.username); avatar.setAttribute('aria-expanded', 'false');
  if (user.avatar) {
    const image = el('img'); image.src = user.avatar; image.alt = '';
    image.onerror = () => { avatar.textContent = user.username.slice(0, 1).toUpperCase(); };
    avatar.append(image);
  } else avatar.textContent = user.username.slice(0, 1).toUpperCase();
  avatar.onclick = event => {
    closeSavedLists();
    options.hidden = !options.hidden; avatar.setAttribute('aria-expanded', String(!options.hidden));
    if (!options.hidden && event.detail === 0) ownList.focus();
  };
  options.append(ownList, savedEntry);
  if (user.notifications) {
    const settings = el('button', 'Notifications', 'notification-settings');
    settings.onclick = () => {
      closeSavedLists(); options.hidden = true; avatar.setAttribute('aria-expanded', 'false');
      openNotifications();
    };
    options.append(settings);
  }
  const access = el('button', 'MCP access');
  access.onclick = () => {
    closeSavedLists(); options.hidden = true; avatar.setAttribute('aria-expanded', 'false');
    openMcpSettings();
  };
  options.append(access);
  options.append(logout); menu.append(avatar, options); $('#account-slot').replaceChildren(menu);
}
function showNotice(message, {duration = 0, source = ''} = {}) {
  const island = $('#save-progress');
  if (!message) {
    $('#notice').textContent = '';
    if (island.dataset.state === 'notice') hideIsland();
    return;
  }
  openSaveProgress(); island.dataset.state = 'notice'; island.dataset.source = source;
  $('#notice').textContent = message;
  $('#dismiss-progress').hidden = Boolean(duration);
  if (duration) progressTimers.push(setTimeout(dismissIsland, duration));
}
function hideIsland() {
  const island = $('#save-progress');
  for (const timer of progressTimers) clearTimeout(timer);
  progressTimers = []; island.hidden = true; delete island.dataset.open;
  delete island.dataset.source; $('#notice').textContent = '';
}
function dismissIsland() {
  delete $('#save-progress').dataset.open;
  progressTimers.push(setTimeout(hideIsland, 350));
}
let archiveOpen = false;
let ownerLists = null;
function updateViews() {
  $('#wish-views').hidden = !ownerLists;
  if (!ownerLists) return;
  $('#active-view').textContent = `Wishlist (${ownerLists.items.length})`;
  $('#archived-view').textContent = `Archived (${ownerLists.archived.length})`;
  $('#active-view').setAttribute('aria-pressed', String(!archiveOpen));
  $('#archived-view').setAttribute('aria-pressed', String(archiveOpen));
}
function displayWishes(data) {
  hideOwnerTip();
  updateViews();
  form.hidden = !data.mine || (archiveOpen && !form.dataset.id);
  syncEditor();
  const items = archiveOpen ? data.archived : data.items;
  for (const figure of document.querySelectorAll('#items .drawing')) forgetGallery(figure);
  $('#items').replaceChildren(...items.map((item, index) => card(item, index, data.can_save)));
  $('#empty').hidden = !!items.length;
  if (!items.length) $('#empty').textContent = archiveOpen ? 'No archived wishes yet.' :
    data.mine ? 'The list is empty. Add your first gift.' : 'Nothing here yet.';
  ensureZoom();
}
function switchView(archived) {
  if (composerBusy || !ownerLists || archiveOpen === archived) return;
  if (form.dataset.id) {
    showNotice('Save or cancel your edit before switching lists.');
    return;
  }
  if (!archiveOpen) {
    // Drag and keyboard reordering update the DOM directly.
    const byId = new Map(ownerLists.items.map(item => [String(item.id), item]));
    ownerLists.items = [...document.querySelectorAll('#items .gift')].map(node => byId.get(node.dataset.id));
  }
  archiveOpen = archived;
  displayWishes(ownerLists);
}
$('#active-view').onclick = () => switchView(false);
$('#archived-view').onclick = () => switchView(true);
async function toggleArchive(item) {
  if (composerBusy) return;
  const editing = String(item.id) === form.dataset.id;
  if (editing && !item.archived_at) {
    showNotice('Save or cancel your edit first.');
    return;
  }
  if (editing && !confirm('Restore this wish and discard your unsaved edits?')) return;
  setComposerBusy(true);
  try {
    const response = await fetch(`/api/items/${item.id}/archived`, {method: item.archived_at ? 'DELETE' : 'PUT'});
    if (!response.ok) throw new Error();
    if (editing) { resetComposer(); closeSheet(); }
    await load();
  } catch { showNotice('Could not confirm the change. Please try again.'); }
  finally { setComposerBusy(false); }
}
async function load(parent = null) {
  hideOwnerTip();
  clearSavedNotice();
  $('#wishlist-actions').hidden = true;
  const version = ++loadVersion;
  $('#empty').hidden = true; $('#retry').hidden = true;
  // Public lists must remain readable even if the separate account request fails.
  const list = username ? beginSpan('browser.wishlist.load', parent, {route:'/{username}'}) : null;
  accountRequest = fetch('/api/me', {}, list?.context || parent).then(response => { if (!response.ok) throw new Error(); return response.json(); })
    .then(data => { if (version === loadVersion) setAccount(data.user); return data.user; }).catch(() => undefined);
  if (!username) {
    $('#empty').hidden = false; $('#empty').textContent = 'Open a list at /username, or sign in.';
    $('#home-signin').hidden = false;
    const user = await accountRequest;
    if (user) {
      const link = el('a', 'Open my wishlist', 'home-signin'); link.href = '/' + encodeURIComponent(user.username);
      $('#empty').replaceChildren(link); $('#home-signin').hidden = true;
    }
    return;
  }
  try {
    const response = await fetch('/api/wishlists/' + encodeURIComponent(username), {}, list.context);
    if (version !== loadVersion) return;
    if (response.status === 404) {
      ownerLists = null; archiveOpen = false; updateViews();
      $('#items').replaceChildren(); form.hidden = true; syncEditor();
      $('#empty').hidden = false; $('#empty').textContent = 'This wishlist does not exist yet.'; return;
    }
    if (!response.ok) throw new Error();
    const decode = beginSpan('browser.wishlist.json', list.context);
    let data;
    try { data = await response.json(); } finally { decode.end(); }
    if (version !== loadVersion) return;
    const render = beginSpan('browser.render', list.context);
    try {
      setWishlistSaving(data);
      document.title = data.owner.username + ' / Wishlist';
      $('#owner-name').textContent = data.owner.name || data.owner.username;
      ownerLists = data.mine ? { ...data, items: [...data.items], archived: [...(data.archived || [])] } : null;
      if (!ownerLists) archiveOpen = false;
      displayWishes(ownerLists || data);
    } finally { render.end(); }
  } catch {
    list.end({error:true});
    if (version !== loadVersion) return;
    $('#empty').hidden = false; $('#empty').textContent = 'Could not load the wishlist. Check your connection and try again.';
    $('#retry').hidden = false;
  } finally { list.end(); }
}
$('#retry').onclick = () => load();
function closeReservation(focus = false) {
  $('#reserve').hidden = true;
  if (focus && current?.toggle.isConnected) current.toggle.focus();
}
const guestNameKey = 'wishlist.lastGuestReservationName';
async function openReservation(item, toggle, authenticated) {
  if (reservationBusy) return;
  reservationBusy = true;
  const action = beginSpan('browser.reservation');
  const wait = beginSpan('browser.account.wait', action.context);
  const user = authenticated ?? await accountRequest;
  wait.end({error:user === undefined});
  reservationBusy = false;
  if (user === undefined) {
    action.end({error:true});
    showNotice('Could not check your account. Reload the page and try again.'); return;
  }
  if (user && item.reserved && item.can_release === false) {
    action.end(); showNotice('This gift was reserved by someone else.'); return;
  }
  if (user) { await saveReservation(item, toggle, undefined, action); return; }
  current = {item, toggle}; $('#reserve-form').reset(); $('#name-error').textContent = '';
  if (!item.reserved) {
    try { $('#name').value = (localStorage.getItem(guestNameKey) || '').slice(0, $('#name').maxLength); }
    catch { /* Storage is optional in private or restricted browsers. */ }
  }
  $('#reservation-heading').textContent = item.reserved ? 'Release gift' : 'Reserve gift';
  $('#name-hint').textContent = item.reserved ? 'Use the same name.' : 'Names are unique. Use a name that is yours.';
  $('#reserve').hidden = false; placeReserve(); $('#name').focus(); action.end();
}
const ownerTip = $('#owner-tip'); let tipAnchor = null;
function hideOwnerTip() {
  tipAnchor?.removeAttribute('aria-describedby'); tipAnchor = null; ownerTip.hidden = true;
}
function placeReserve() {
  if (tipAnchor && !tipAnchor.isConnected) hideOwnerTip();
  const pop = tipAnchor ? ownerTip : $('#reserve'), anchor = tipAnchor || current?.toggle;
  if (pop.hidden || !anchor?.isConnected) return;
  const viewport = window.visualViewport;
  const top = viewport?.offsetTop || 0, leftEdge = viewport?.offsetLeft || 0;
  const width = viewport?.width || innerWidth, height = viewport?.height || innerHeight;
  pop.style.maxHeight = Math.max(100, height - 24) + 'px';
  const box = anchor.getBoundingClientRect();
  const left = Math.max(leftEdge + 12, Math.min(leftEdge + width - pop.offsetWidth - 12, box.left + box.width / 2 - pop.offsetWidth / 2));
  const above = box.top - pop.offsetHeight - 12 >= top + 12;
  pop.style.left = left + 'px';
  pop.style.top = Math.max(top + 12, Math.min(top + height - pop.offsetHeight - 12, above ? box.top - pop.offsetHeight - 12 : box.bottom + 12)) + 'px';
  pop.classList.toggle('below', !above);
  pop.style.setProperty('--arrow-left', Math.max(14, Math.min(pop.offsetWidth - 14, box.left + box.width / 2 - left)) + 'px');
}
addEventListener('resize', placeReserve); addEventListener('scroll', placeReserve, true);
window.visualViewport?.addEventListener('resize', placeReserve);
window.visualViewport?.addEventListener('scroll', placeReserve);
async function saveReservation(item, toggle, name, action) {
  if (reservationBusy) return;
  action ??= beginSpan('browser.reservation');
  const signedIn = name === undefined;
  const button = $('#reserve-form').querySelector('button');
  const reportError = message => {
    if (signedIn) showNotice(message);
    else { $('#name-error').textContent = message; placeReserve(); }
  };
  const paint = reserved => {
    toggle.setAttribute('aria-checked', String(reserved));
    toggle.parentElement.querySelector('.reservation-status').textContent = reserved ? 'Reserved' : 'Available';
  };
  paint(!item.reserved);
  reservationBusy = true; button.disabled = true; toggle.disabled = true;
  $('#name-error').textContent = ''; showNotice('');
  try {
    const response = await fetch('/api/items/' + item.id + '/' + (item.reserved ? 'release' : 'reserve'), {
      method: 'POST', headers: {'content-type': 'application/json'},
      body: signedIn ? undefined : JSON.stringify({name})
    }, action.context);
    if (!response.ok) {
      action.end({error:true, status:response.status});
      reportError(response.status === 409 ? 'This gift is already reserved. Reload the page for its current status.' : response.status === 403 ? (signedIn ? 'This gift was reserved by someone else.' : 'The name does not match the reservation.') : 'Could not save. Please try again.');
      return;
    }
    const result = await response.json();
    if (!signedIn && result.reserved && !item.reserved) {
      try { localStorage.setItem(guestNameKey, name); } catch { /* The reservation already succeeded. */ }
    }
    item.reserved = result.reserved;
    if (signedIn) item.can_release = result.reserved;
    closeReservation();
  } catch { action.end({error:true}); reportError('Connection failed. Please try again.'); }
  finally { paint(item.reserved); action.end(); reservationBusy = false; button.disabled = false; toggle.disabled = false; if (signedIn || $('#reserve').hidden) toggle.focus(); }
}
$('#reserve-form').onsubmit = async event => {
  event.preventDefault(); if (reservationBusy || !current) return;
  await saveReservation(current.item, current.toggle, $('#name').value.trim());
};
addEventListener('keydown', event => {
  if (event.key === 'Escape' && $('#saved-sheet').open) return;
  if (event.key === 'Escape') {
    hideOwnerTip(); pendingZoom++;
    for (const figure of document.querySelectorAll('.drawing[data-zoom-loading]')) delete figure.dataset.zoomLoading;
    if (zoomOpening) closeZoomWhenReady = true;
    else zoom?.close();
    if (!$('#reserve').hidden) closeReservation(true);
    const options = $('.account-options');
    if (options?.contains(document.activeElement)) $('.account-avatar').focus();
    if (options) options.hidden = true;
    $('.account-avatar')?.setAttribute('aria-expanded', 'false');
    closeSavedLists();
  }
});
document.addEventListener('pointerdown', event => {
  if (tipAnchor && !tipAnchor.parentElement?.contains(event.target)) hideOwnerTip();
  if (zoomOpening && event.target.matches('.medium-zoom-overlay,.medium-zoom-image--opened')) closeZoomWhenReady = true;
  if (!$('#reserve').hidden && !$('#reserve').contains(event.target) && !current?.toggle.contains(event.target)) closeReservation();
  if (!$('.account-menu')?.contains(event.target) && !$('#saved-sheet').contains(event.target)) {
    const options = $('.account-options'); if (options) options.hidden = true;
    $('.account-avatar')?.setAttribute('aria-expanded', 'false');
    closeSavedLists();
  }
});
function clearPreview() {
  for (const photo of composerPhotos) if (photo.file) URL.revokeObjectURL(photo.url);
  composerPhotos = []; renderPhotos();
}
function movePhoto(id, targetId) {
  if (composerBusy || id === targetId) return;
  const from = composerPhotos.findIndex(photo => photo.id === id);
  const to = composerPhotos.findIndex(photo => photo.id === targetId);
  if (from < 0 || to < 0) return;
  composerPhotos.splice(to, 0, composerPhotos.splice(from, 1)[0]); renderPhotos();
}
function renderPhotos() {
  $('#photo-previews').replaceChildren(...composerPhotos.map((photo, index) => {
    const tile = el('div', null, 'photo-tile'); tile.dataset.photoId = photo.id;
    tile.setAttribute('role', 'listitem'); tile.draggable = !composerBusy; tile.tabIndex = 0;
    tile.setAttribute('aria-label', 'Photo ' + (index + 1));
    tile.onpointerdown = event => {
      if (composerBusy || event.target.closest('button') || event.pointerType === 'mouse') return;
      tile.focus({preventScroll: true}); draggedPhoto = photo.id;
      $('#photo-previews').setPointerCapture(event.pointerId);
    };
    tile.onkeydown = event => {
      if (event.target !== tile || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      event.preventDefault();
      movePhoto(photo.id, composerPhotos[index + (event.key === 'ArrowLeft' ? -1 : 1)]?.id);
      $('#photo-previews [data-photo-id="' + photo.id + '"]')?.focus();
    };
    const image = el('img'); image.src = photo.url; image.alt = 'Photo ' + (index + 1); image.draggable = false; image.loading = 'lazy'; image.decoding = 'async';
    if (!index) image.id = 'photo-preview';
    const remove = el('button', null, 'photo-remove');
    remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"/></svg>'; remove.type = 'button';
    remove.setAttribute('aria-label', 'Remove photo ' + (index + 1));
    remove.onclick = () => {
      if (composerBusy) return;
      if (photo.file) URL.revokeObjectURL(photo.url);
      composerPhotos = composerPhotos.filter(value => value !== photo); renderPhotos();
    };
    tile.ondragstart = event => { if (composerBusy) { event.preventDefault(); return; } draggedPhoto = photo.id; event.dataTransfer.setData('text/plain', photo.id); event.dataTransfer.effectAllowed = 'move'; };
    tile.ondragover = event => event.preventDefault();
    tile.ondrop = event => { event.preventDefault(); movePhoto(event.dataTransfer.getData('text/plain'), photo.id); draggedPhoto = null; };
    tile.ondragend = () => { draggedPhoto = null; };
    tile.append(image, remove); return tile;
  }));
}
$('#photo-previews').onpointermove = event => {
  if (!draggedPhoto || composerBusy) return;
  const tile = document.elementFromPoint(event.clientX, event.clientY)?.closest('.photo-tile');
  if (tile) movePhoto(draggedPhoto, tile.dataset.photoId);
};
$('#photo-previews').onpointerup = $('#photo-previews').onpointercancel = () => { draggedPhoto = null; };
function resetComposer() {
  if (!composerBusy) { for (const timer of progressTimers) clearTimeout(timer); progressTimers = []; delete $('#save-progress').dataset.open; $('#save-progress').hidden = true; }
  composerRequestId = null; composerRevision++; $('#photo-input-status').textContent = '';
  form.reset(); delete form.dataset.id; composerLinks = []; renderLinkBadges();
  if (archiveOpen) { form.hidden = true; syncEditor(); }
  clearPreview(); form.querySelector('[type=submit]').textContent = 'Add';
  for (const id of ['cancel-edit', 'delete-item']) $('#' + id).hidden = true;
  $('#composer-error').textContent = ''; field('links').removeAttribute('aria-invalid'); resizeComposerText();
}
function setComposerBusy(busy) {
  composerBusy = busy;
  for (const control of form.elements) control.disabled = busy && control.id !== 'stop-saving';
  form.setAttribute('aria-busy', String(busy));
}
$('#cancel-edit').onclick = () => {
  if (composerBusy) return;
  resetComposer(); closeSheet();
};
function openSaveProgress() {
  delete $('#save-progress').dataset.source;
  for (const timer of progressTimers) clearTimeout(timer);
  progressTimers = [];
  $('#island-toggle').setAttribute('aria-expanded', 'false');
  $('#save-progress').hidden = false; $('#dismiss-progress').hidden = true;
  requestAnimationFrame(() => { $('#save-progress').dataset.open = ''; });
}
function completeSaveProgress() {
  $('#save-progress').dataset.state = 'success'; saveStatus('Saved', '', 100);
  progressTimers.push(setTimeout(() => {
    delete $('#save-progress').dataset.open;
    progressTimers.push(setTimeout(() => { $('#save-progress').hidden = true; }, 350));
  }, 900));
}
function updateSavedCard(item) {
  const previous = $('#items [data-id="' + item.id + '"]');
  if (ownerLists) {
    const archived = Boolean(item.archived_at);
    const target = archived ? 'archived' : 'items';
    const other = archived ? 'items' : 'archived';
    ownerLists[other] = ownerLists[other].filter(value => value.id !== item.id);
    const items = ownerLists[target];
    const index = items.findIndex(value => value.id === item.id);
    if (index < 0) items.push(item); else items[index] = item;
    if (archived) items.sort((a, b) => b.archived_at.localeCompare(a.archived_at));
    updateViews();
    // Another session may have moved this wish while the editor was open.
    if (archived !== archiveOpen) {
      const figure = previous?.querySelector('.drawing');
      if (figure) forgetGallery(figure);
      previous?.remove();
      if (!$('#items').childElementCount) displayWishes(ownerLists);
      return;
    }
  }
  const node = card(item);
  if (previous) { const figure = previous.querySelector('.drawing'); if (figure) forgetGallery(figure); previous.replaceWith(node); } else $('#items').append(node);
  $('#empty').hidden = true; ensureZoom();
}
function saveStatus(message, detail = '', percent = null) {
  $('#save-status').textContent = message; $('#save-detail').textContent = detail;
  if (percent === null) $('#save-meter').removeAttribute('value');
  else $('#save-meter').value = percent;
}
function uploadPhoto(itemId, photo, signal, onProgress, onReceived, parent) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const url = '/api/items/' + itemId + '/images/' + photo.id;
    const span = beginSpan('browser.upload', parent, {route: routeOf(url), method: 'PUT'});
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => { span.end({error: true}); xhr.abort(); cleanup(); reject(new DOMException('Saving stopped', 'AbortError')); };
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, {once: true});
    xhr.open('PUT', url); xhr.setRequestHeader('traceparent', traceHeader(span.context)); rememberRequest(url, parent);
    xhr.upload.onprogress = event => { if (event.lengthComputable) onProgress(event.loaded / event.total); };
    xhr.upload.onload = onReceived;
    xhr.onload = () => {
      span.end({status: xhr.status, error: xhr.status >= 400}); cleanup();
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error('Gift saved, but the photo was not saved (HTTP ' + xhr.status + '). ' +
          (xhr.status === 413 ? 'The proxy rejected the upload. Your files are kept; try Save again.' : 'Check the file or connection and try Save again.'))); return;
      }
      try { JSON.parse(xhr.responseText); resolve(); }
      catch { reject(new Error('The server returned an invalid upload response. Your files are kept; try Save again.')); }
    };
    xhr.onerror = () => { span.end({error: true}); cleanup(); reject(new TypeError('Upload connection failed')); };
    const data = new FormData(); data.append('file', photo.file); xhr.send(data);
  });
}
$('#stop-saving').onclick = () => saveController?.abort();
$('#island-toggle').onclick = event => {
  const button = event.currentTarget; button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'));
};
$('#dismiss-progress').onclick = dismissIsland;
addEventListener('beforeunload', event => { if (saveController) { event.preventDefault(); event.returnValue = ''; } });
form.onsubmit = async event => {
  event.preventDefault(); if (composerBusy) return;
  if (clipboardBusy) { $('#photo-input-status').textContent = 'Please wait for the clipboard image to finish loading.'; return; }
  if (!commitLinks()) return;
  composerRequestId ||= crypto.randomUUID();
  const body = {request_id: composerRequestId, title: field('title').value, description: field('description').value, price: field('price').value, links: [...composerLinks]};
  const editing = form.dataset.id;
  saveController = new AbortController(); const controller = saveController;
  const started = Date.now();
  const saveSpan = beginSpan('browser.save'); let saveFailed = false;
  openSaveProgress(); $('#save-progress').dataset.state = 'saving'; $('#stop-saving').hidden = false;
  const submitButton = form.querySelector('[type=submit]'); submitButton.textContent = 'Saving…';
  saveStatus(editing ? 'Saving changes…' : 'Creating gift…', 'Your form and selected photos are kept until saving finishes.');
  const tick = () => { const seconds = Math.floor((Date.now() - started) / 1000); $('#save-elapsed').textContent = 'Elapsed ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'); };
  tick(); const timer = setInterval(tick, 1000);
  setComposerBusy(true); $('#composer-error').textContent = ''; showNotice('');
  try {
    if (!body.title.trim()) throw new Error('Enter a title.');
    if (body.links.length > 20) throw new Error('Use no more than 20 links.');
    for (const url of body.links) if (!service(url)) throw new Error('Links must start with http:// or https://.');
    const response = await fetch(editing ? '/api/items/' + editing : '/api/wishlists/' + encodeURIComponent(username) + '/items', {
      signal: controller.signal, method: editing ? 'PATCH' : 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)
    }, saveSpan.context);
    if (!response.ok) throw new Error(response.status === 401 ? 'Please sign in again.' : response.status === 403 ? 'This is not your wishlist.' : 'Could not save. Check the fields and links.');
    const item = await response.json();
    form.dataset.id = item.id;
    $('#cancel-edit').hidden = false; $('#delete-item').hidden = false;
    // A previous upload may have committed even if its response was lost.
    const remoteIds = new Set((item.photos || []).map(photo => photo.id));
    for (const photo of composerPhotos) if (remoteIds.has(photo.id)) photo.persisted = true;
    const saveOrder = async () => {
      const response = await fetch('/api/items/' + item.id + '/images', {
        signal: controller.signal, method: 'PATCH', headers: {'content-type': 'application/json'},
        body: JSON.stringify({ids: composerPhotos.filter(photo => photo.persisted).map(photo => photo.id)})
      }, saveSpan.context);
      if (!response.ok) throw new Error('Gift saved, but the photo order was not saved. Try Save again.');
      item.photos = (await response.json()).photos; item.image = item.photos[0]?.url || null;
    };
    const sameOrder = ids => ids.length === (item.photos || []).length && ids.every((id, index) => id === item.photos[index].id);
    const persistedIds = composerPhotos.filter(photo => photo.persisted).map(photo => photo.id);
    if (!sameOrder(persistedIds)) { saveStatus('Updating gallery…'); await saveOrder(); }
    const pending = composerPhotos.filter(photo => !photo.persisted);
    const totalBytes = pending.reduce((total, photo) => total + photo.file.size, 0);
    const sent = new Map(); let completed = 0;
    const formatBytes = value => value >= 1024 * 1024 ? (value / (1024 * 1024)).toFixed(1) + ' MB' : Math.round(value / 1024) + ' KB';
    const update = (photo, ratio, received = false) => {
      sent.set(photo.id, photo.file.size * ratio);
      const transferred = [...sent.values()].reduce((sum, bytes) => sum + bytes, 0);
      saveStatus((received ? 'Optimizing and saving photos' : 'Uploading photos') + ' — ' + completed + ' of ' + pending.length + ' saved',
        photo.file.name + ' · ' + formatBytes(transferred) + ' / ' + formatBytes(totalBytes), received ? null : (totalBytes ? transferred / totalBytes * 100 : 0));
      const tile = $('#photo-previews [data-photo-id="' + photo.id + '"]');
      if (tile) tile.dataset.upload = received ? 'Saving…' : 'Uploading ' + Math.round(ratio * 100) + '%';
    };
    await Promise.all(pending.map(async photo => {
      if (controller.signal.aborted) throw new DOMException('Saving stopped', 'AbortError');
      update(photo, 0);
      await uploadPhoto(item.id, photo, controller.signal, ratio => update(photo, ratio), () => update(photo, 1, true), saveSpan.context);
      photo.persisted = true; completed++;
      const tile = $('#photo-previews [data-photo-id="' + photo.id + '"]');
      if (tile) tile.dataset.upload = 'Saved';
    }));
    if (pending.length) { saveStatus('Finishing…'); await saveOrder(); }
    const renderSpan = beginSpan('browser.render', saveSpan.context);
    updateSavedCard(item); resetComposer(); closeSheet(); renderSpan.end(); completeSaveProgress();
  } catch (error) {
    saveFailed = true; controller.abort();
    const stopped = error.name === 'AbortError';
    saveStatus(stopped ? 'Saving stopped' : 'Saving could not finish', (stopped ? '' : error.message + ' ') + 'Your form is kept. Some photos may already be saved; retry resumes without duplicates.');
    $('#save-progress').dataset.state = 'error';
    $('#composer-error').textContent = stopped ? 'Saving stopped. Your changes and selected files are kept. Press Save to resume.' : error instanceof TypeError ? 'Connection failed. Your form is kept; please try again.' : error.message;
  } finally {
    $('#dismiss-progress').hidden = !saveFailed; saveSpan.end({error: saveFailed}); clearInterval(timer); saveController = null; $('#stop-saving').hidden = true;
    for (const tile of document.querySelectorAll('.photo-tile')) delete tile.dataset.upload;
    submitButton.textContent = form.dataset.id ? 'Save' : 'Add'; setComposerBusy(false);
  }
};
async function deleteGift(id) {
  if (composerBusy || !id || !confirm('Delete this gift? Its reservation will also be removed.')) return;
  setComposerBusy(true);
  try {
    const response = await fetch('/api/items/' + id, {method: 'DELETE'});
    if (!response.ok) throw new Error();
    if (String(form.dataset.id) === String(id)) { resetComposer(); closeSheet(); }
    showNotice(''); await load();
  } catch { showNotice('Could not delete the gift. Please try again.'); }
  finally { setComposerBusy(false); }
}
$('#delete-item').onclick = () => deleteGift(form.dataset.id);
function renderLinkBadges() {
  $('#link-badges').replaceChildren(...composerLinks.map(url => {
    const info = service(url);
    const badge = el('button', null, 'link-badge'); badge.type = 'button';
    badge.title = url; badge.setAttribute('aria-label', 'Edit link ' + url);
    if (info && info.kind !== 'web') {
      const image = el('img'); image.src = '/static/assets/' + info.kind + '.webp'; image.alt = ''; badge.append(image);
    } else badge.textContent = (info?.label || '?').slice(0, 1).toUpperCase();
    const remove = () => { if (composerBusy) return; composerLinks = composerLinks.filter(value => value !== url); renderLinkBadges(); };
    badge.onclick = () => {
      if (composerBusy || !commitLinks()) return;
      remove(); field('links').value = url; field('links').focus();
    };
    badge.onkeydown = event => {
      if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); remove(); field('links').focus(); }
    };
    return badge;
  }));
  $('#link-badges').scrollLeft = $('#link-badges').scrollWidth;
}
function linkProblem(url) {
  if (url.length > 2048) return 'Each link must be 2048 characters or fewer.';
  if (url && (!/^https?:\/\/[^\s]+$/i.test(url) || !service(url))) return 'Enter a valid URL starting with http:// or https://.';
  return '';
}
function clearLinkNotice() {
  if ($('#save-progress').dataset.source === 'links') hideIsland();
}
field('links').oninput = () => {
  field('links').setAttribute('aria-invalid', String(Boolean(linkProblem(field('links').value.trim()))));
  clearLinkNotice();
};
function commitLinks(value = field('links').value) {
  const values = value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  const next = [...new Set([...composerLinks, ...values])];
  const problem = values.map(linkProblem).find(Boolean) || (next.length > 20 && 'Use no more than 20 links.');
  if (problem) {
    field('links').setAttribute('aria-invalid', 'true'); showNotice(problem, {duration: 3500, source: 'links'}); return false;
  }
  clearLinkNotice(); field('links').removeAttribute('aria-invalid');
  composerLinks = next; field('links').value = ''; renderLinkBadges(); return true;
}
field('links').onkeydown = event => {
  if (event.isComposing || composerBusy) return;
  if (event.key === 'Enter') { event.preventDefault(); commitLinks(); }
  else if (event.key === 'Backspace' && !field('links').value && composerLinks.length) {
    event.preventDefault(); field('links').value = composerLinks.pop(); renderLinkBadges();
  }
};
field('links').onpaste = event => {
  const text = event.clipboardData.getData('text');
  if (text.includes('\n')) {
    event.preventDefault();
    const input = event.currentTarget;
    commitLinks(input.value.slice(0, input.selectionStart) + text + input.value.slice(input.selectionEnd));
  }
};
function addPhotos(files) {
  if (composerBusy) return;
  const rejected = files.filter(file => !Object.hasOwn(clipboardTypes, file.type));
  $('#photo-input-status').textContent = rejected.length ? `Unsupported image format: ${rejected.map(file => file.name).join(', ')}. Choose JPEG, PNG, WebP or GIF.` : '';
  for (const file of files.filter(file => Object.hasOwn(clipboardTypes, file.type))) composerPhotos.push({id: crypto.randomUUID(), file, url: URL.createObjectURL(file), persisted: false});
  renderPhotos();
}
field('image').onchange = () => {
  const files = [...field('image').files]; field('image').value = ''; addPhotos(files);
};
const photoDrop = $('.photo-field');
$('#choose-photos').onclick = () => { if (!composerBusy) field('image').click(); };
const clipboardTypes = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif'};
$('#paste-photos').onclick = async () => {
  if (composerBusy || clipboardBusy) return;
  const revision = composerRevision;
  const button = $('#paste-photos');
  const status = message => { if (revision === composerRevision) $('#photo-input-status').textContent = message; };
  if (!navigator.clipboard?.read) {
    status('Choose Files, or use a keyboard: Press Ctrl+V / ⌘V here. Direct clipboard access is unavailable in this browser.'); return;
  }
  clipboardBusy = true; button.disabled = true; button.setAttribute('aria-busy', 'true');
  button.querySelector('.photo-source-label').textContent = 'Reading…'; status('Reading clipboard…');
  try {
    const items = await navigator.clipboard.read();
    const files = [];
    for (const item of items) {
      const type = item.types.find(type => clipboardTypes[type]);
      if (type) files.push(new File([await item.getType(type)], 'clipboard-' + Date.now() + '-' + files.length + '.' + clipboardTypes[type], {type}));
    }
    if (revision !== composerRevision) return;
    if (!files.length) { status('No image in the clipboard. Copy an image and try again.'); return; }
    addPhotos(files); status(files.length === 1 ? 'Image added from clipboard.' : files.length + ' images added from clipboard.');
  } catch {
    status('Clipboard access was denied or unavailable. Choose Files, or use a keyboard: Press Ctrl+V / ⌘V here.');
  } finally {
    clipboardBusy = false; button.disabled = composerBusy; button.removeAttribute('aria-busy');
    button.querySelector('.photo-source-label').textContent = 'Paste';
  }
};
photoDrop.addEventListener('paste', event => {
  if (composerBusy || clipboardBusy) return;
  const data = event.clipboardData;
  const incoming = data?.files?.length ? [...data.files] : [...(data?.items || [])].filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean);
  const files = incoming.filter(file => clipboardTypes[file.type]);
  if (!files.length) { $('#photo-input-status').textContent = 'No image in the clipboard. Copy an image and try again.'; return; }
  event.preventDefault(); addPhotos(files);
  $('#photo-input-status').textContent = files.length === 1 ? 'Image pasted.' : files.length + ' images pasted.';
});
photoDrop.ondragover = event => { event.preventDefault(); if (!composerBusy) photoDrop.classList.add('is-dragover'); };
photoDrop.ondragleave = () => photoDrop.classList.remove('is-dragover');
photoDrop.ondrop = event => { event.preventDefault(); photoDrop.classList.remove('is-dragover'); addPhotos([...event.dataTransfer.files]); };
function resizeComposerText() {
  for (const textarea of form.querySelectorAll('textarea')) {
    textarea.style.height = 'auto'; textarea.style.height = (textarea.scrollHeight + textarea.offsetHeight - textarea.clientHeight) + 'px';
  }
}
field('description').addEventListener('input', resizeComposerText);
let composerWidth = innerWidth;
addEventListener('resize', () => {
  if (innerWidth !== composerWidth) { composerWidth = innerWidth; resizeComposerText(); }
});
function startEdit(item) {
  if (form.dataset.id === String(item.id)) {
    if (phone.matches) openSheet('Edit gift'); else field('title').focus();
    return;
  }
  const hasDraft = form.dataset.id || composerPhotos.length || composerLinks.length ||
    ['title', 'price', 'description', 'links'].some(name => field(name).value);
  if (hasDraft && !confirm('Discard your current draft and edit this gift?')) return;
  closeReservation(); resetComposer(); form.hidden = false; form.dataset.id = item.id; syncEditor();
  for (const name of ['title', 'description', 'price']) field(name).value = item[name] || '';
  composerLinks = [...(item.links || [])]; renderLinkBadges();
  composerPhotos = (item.photos || []).map(photo => ({...photo, persisted: true})); renderPhotos();
  $('#cancel-edit').hidden = false; $('#delete-item').hidden = false;
  form.querySelector('[type=submit]').textContent = 'Save';
  if (phone.matches) { openSheet('Edit gift'); return; }
  resizeComposerText();
  form.scrollIntoView({block: 'start'}); field('title').focus({preventScroll: true});
}
const sheet = $('#editor-sheet'), launcher = $('#open-editor'), phone = matchMedia('(max-width:600px)');
const progress = $('#save-progress');
function closeSheet() {
  if (sheet.open) sheet.close();
  document.body.append(progress);
}
function syncEditor() {
  const mobile = phone.matches && !form.hidden;
  launcher.hidden = !mobile;
  if (mobile) { if (form.parentElement !== sheet) sheet.append(form); }
  else { closeSheet(); $('#empty').before(form); }
}
function openSheet(title) {
  if (!phone.matches || form.hidden) return;
  $('#sheet-title').textContent = title;
  sheet.append(progress); if (!sheet.open) sheet.showModal();
  sheet.scrollTop = 0; resizeComposerText();
}
function dismissSheet() { if (!composerBusy) closeSheet(); }
launcher.onclick = () => openSheet(form.dataset.id ? 'Edit gift' : 'Add gift');
$('#close-sheet').onclick = dismissSheet;
sheet.oncancel = event => { event.preventDefault(); dismissSheet(); };
$('#add-link').onclick = () => { commitLinks(); field('links').focus(); };
function syncWishlistActions() {
  (phone.matches ? $('#page-actions') : $('.wishlist-tools')).append($('#wishlist-actions'));
}
syncWishlistActions();
phone.addEventListener('change', syncWishlistActions);
phone.addEventListener('change', syncEditor);
addEventListener('resize', positionSavedFlyout);
phone.addEventListener('change', () => closeSavedLists({restoreFocus: $('#saved-sheet').open}));
load(pageSpan.context);

const notifications = $('#notifications');
const telegramTip = $('#telegram-tip');
let pairingTimer, pairingImage, settingsRequest = 0;
async function telegramSettings(action, version = '') {
  const response = await fetch('/api/telegram', {method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-Wishlist-Settings': '1'
  }, body: JSON.stringify({action, version})});
  if (!response.ok) throw new Error();
  return response.json();
}
function releasePairing() {
  clearTimeout(pairingTimer);
  if (pairingImage) URL.revokeObjectURL(pairingImage);
  pairingImage = null;
  $('#telegram-actions').replaceChildren();
}
notifications.querySelector('header button').onclick = () => notifications.close();
notifications.onclose = () => {
  settingsRequest++; releasePairing(); $('.account-avatar')?.focus();
};
function dismissTelegramTip() {
  if (telegramTip.hidden) return;
  telegramTip.hidden = true;
  try { localStorage.setItem(telegramTip.dataset.key, 'seen'); } catch { /* Storage is optional. */ }
}
function openNotifications() {
  notifications.showModal();
  void updateSettings('status');
}
async function updateSettings(action, version = '', polling = false) {
  const seq = ++settingsRequest;
  const state = $('#telegram-state'), actions = $('#telegram-actions');
  const button = (text, run, cls = '') => {
    const control = el('button', text, cls); control.onclick = run; actions.append(control);
    return control;
  };
  if (!polling) { releasePairing(); state.textContent = 'Checking Telegram…'; }
  try {
    const data = await telegramSettings(action, version);
    if (seq !== settingsRequest || !notifications.open) return;
    dismissTelegramTip();
    const apply = op => updateSettings(op, data.version);
    if (data.pending && (data.url || (polling && version === data.version))) {
      if (data.url) {
        state.textContent = 'Confirm in Socrat Bot within 10 minutes. Keep this link private.';
        const link = el('a', 'Open Telegram ↗', 'telegram-primary');
        link.href = data.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
        const image = el('img'); image.alt = 'Scan with your phone to connect Telegram';
        const bytes = Uint8Array.from(atob(data.qr), c => c.charCodeAt(0));
        pairingImage = URL.createObjectURL(new Blob([bytes], {type:'image/png'}));
        image.src = pairingImage; actions.append(image, link);
        button('Cancel connection', () => apply('cancel'));
      }
      pairingTimer = setTimeout(() => updateSettings('status', data.version, true), 3000);
      return;
    }
    releasePairing();
    if (data.linked) {
      state.textContent = data.username ? `Connected · @${data.username}` : 'Telegram connected';
      const toggle = button('New wishes in saved lists', () => apply(data.enabled ? 'disable' : 'enable'), 'telegram-switch');
      toggle.setAttribute('role','switch'); toggle.setAttribute('aria-checked', String(data.enabled));
      button('Disconnect Telegram', () => {
        if (confirm('Disconnect Telegram and stop Wishlist notifications?')) void apply('disconnect');
      });
    } else {
      state.textContent = data.pending ? 'Connection pending. A new link will replace the previous one.' :
        polling ? 'Connection cancelled or expired.' : 'Not connected';
      button(data.pending ? 'Create new link' : 'Connect Telegram', () => apply('connect'), 'telegram-primary');
      if (data.pending) button('Cancel connection', () => apply('cancel'));
    }
  } catch {
    if (seq !== settingsRequest || !notifications.open) return;
    if (polling) {
      const previous = state.textContent;
      const retry = button('Try again', () => {
        retry.remove();
        state.textContent = previous;
        void updateSettings('status', version, true);
      });
      state.textContent = 'Could not check the connection. Your link may still be active.';
      return;
    }
    releasePairing(); state.textContent = 'Could not check the connection. Please try again.';
    button('Try again', () => updateSettings('status'));
  }
}
async function suggestTelegram() {
  try {
    const user = await accountRequest;
    if (!user?.notifications) return;
    const key = 'wishlist:telegram-tip:' + user.username;
    if (localStorage.getItem(key)) return;
    const status = await telegramSettings('status');
    if (status.linked || status.pending || notifications.open || localStorage.getItem(key)) return;
    telegramTip.dataset.key = key;
    telegramTip.hidden = false;
    telegramTip.querySelector('button').onclick = openNotifications;
    telegramTip.querySelector('button:last-child').onclick = dismissTelegramTip;
  } catch { /* Optional suggestion must not affect saving. */ }
}

function openMcpSettings() {
  const dialog = $('#mcp-settings'), form = $('#mcp-create'), list = $('#mcp-list');
  const status = $('#mcp-status'), secret = $('#mcp-secret'), field = secret.querySelector('input');
  const controller = new AbortController();
  const {signal} = controller;
  const url = '/api/mcp/tokens';
  $('#mcp-url').textContent = location.origin + '/api/mcp';
  $('#mcp-close').onclick = () => dialog.close();
  dialog.onclose = () => {
    controller.abort(); field.value = ''; secret.hidden = true;
    list.replaceChildren(); form.reset(); status.textContent = '';
  };
  async function send(method, path, body) {
    const response = await fetch(path, {method, signal, headers: {
      'X-Wishlist-Settings': '1', 'Content-Type': 'application/json'
    }, body: JSON.stringify(body)});
    if (!response.ok) throw new Error();
    return response.status === 204 ? null : response.json();
  }
  async function update(method, path, body) {
    const submit = form.querySelector('button');
    submit.disabled = true; list.inert = true; status.textContent = 'Updating…';
    try {
      if (method) {
        const created = await send(method, path, body);
        if (signal.aborted) return;
        secret.hidden = !created; field.value = created?.token || '';
        if (created) { field.focus(); field.select(); form.reset(); }
      }
      const {tokens} = await send('GET', url);
      if (signal.aborted) return;
      status.textContent = tokens.length ? 'Personal tokens' : 'No tokens yet.';
      list.replaceChildren();
      for (const token of tokens) {
        const row = el('div'), label = el('span', token.label), revoke = el('button', 'Revoke');
        const date = new Date(token.expires * 1000);
        label.append(el('small', `${date <= new Date() ? 'Expired' : 'Expires'} ${date.toLocaleDateString()}`));
        revoke.onclick = () => update('DELETE', `${url}/${token.id}`);
        row.append(label, revoke); list.append(row);
      }
    } catch {
      if (!signal.aborted) status.textContent = 'Could not refresh tokens. Reopen to check before retrying.';
    } finally {
      if (!signal.aborted) { submit.disabled = false; list.inert = false; }
    }
  }
  form.onsubmit = event => {
    event.preventDefault();
    void update('POST', url, {label: form.querySelector('input').value, days: Number(form.querySelector('select').value)});
  };
  dialog.showModal(); void update();
}
