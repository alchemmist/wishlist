let busy = false;
const cards = list => [...list.querySelectorAll(':scope > .gift')];
const ids = list => cards(list).map(card => Number(card.dataset.id));

export function orderHandle(card, title, save) {
  const handle = document.createElement('button');
  handle.type = 'button'; handle.className = 'order-handle';
  handle.title = 'Drag to reorder, or use the up and down arrow keys';
  handle.setAttribute('aria-label', 'Move ' + title);
  handle.setAttribute('aria-keyshortcuts', 'ArrowUp ArrowDown');
  handle.innerHTML = '<svg aria-hidden="true" viewBox="0 0 16 24">' +
    [5,11].flatMap(x => [5,12,19].map(y => `<circle cx="${x}" cy="${y}" r="1.7"/>`)).join('') + '</svg>';
  async function commit(list, previous) {
    list.setAttribute('aria-busy', 'true');
    try { const next = ids(list); if (String(next) !== String(previous)) await save(previous, next); }
    finally { busy = false; list.removeAttribute('aria-busy'); }
  }
  handle.onkeydown = event => {
    if (busy || !['ArrowUp','ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const list = card.parentNode, previous = ids(list), up = event.key === 'ArrowUp';
    const neighbor = up ? card.previousElementSibling : card.nextElementSibling;
    if (!neighbor) return;
    busy = true; list.insertBefore(card, up ? neighbor : neighbor.nextSibling);
    handle.focus(); commit(list, previous);
  };
  handle.onpointerdown = event => {
    if (busy || !event.isPrimary || event.button !== 0) return;
    event.preventDefault(); busy = true;
    const list = card.parentNode, previous = ids(list), rect = card.getBoundingClientRect();
    const gap = document.createElement('div'), grip = event.clientY - rect.top;
    gap.className = 'gift-gap'; gap.style.height = rect.height + 'px';
    card.before(gap); card.classList.add('gift-lifted');
    Object.assign(card.style, {width: rect.width+'px', left:rect.left+'px', top:rect.top+'px'});
    handle.setPointerCapture(event.pointerId);
    let y = event.clientY, frame, last = performance.now();
    const others = cards(list).filter(node => node !== card);
    function place() {
      card.style.top = (y-grip)+'px';
      const before = others.find(node => {
        const box = node.getBoundingClientRect();
        const shift = getComputedStyle(node).transform;
        return y < box.top - (shift === 'none' ? 0 : new DOMMatrix(shift).m42) + box.height/2;
      }) || null;
      const next = gap.nextElementSibling;
      const currentSlot = next === card ? card.nextElementSibling : next;
      if (currentSlot === before) return;
      const tops = others.map(n => n.getBoundingClientRect().top);
      list.insertBefore(gap, before);
      others.forEach((n,i) => {
        n.getAnimations().filter(a => a.id === 'gift-shift').forEach(a => a.cancel());
        const dy = tops[i] - n.getBoundingClientRect().top;
        if (dy && !matchMedia('(prefers-reduced-motion: reduce)').matches)
          n.animate([{transform:`translateY(${dy}px)`},{transform:'none'}], {id:'gift-shift',duration:150,easing:'ease-out'});
      });
    }
    function tick(now) {
      if (!card.isConnected) { finish(false); return; }
      const edge = Math.min(96, innerHeight/5);
      const speed = Math.max(-1, Math.min(1, y < edge ? (y-edge)/edge : Math.max(0,(y-innerHeight+edge)/edge)));
      if (speed) window.scrollBy(0, speed*Math.abs(speed)*Math.min(32,now-last)*0.8);
      last = now; place(); frame = requestAnimationFrame(tick);
    }
    function escape(e) { if (e.key === 'Escape') finish(false); }
    function finish(drop) {
      cancelAnimationFrame(frame); window.removeEventListener('keydown', escape);
      handle.onpointermove = handle.onpointerup = handle.onlostpointercapture = handle.onpointercancel = null;
      if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
      if (drop) { place(); gap.before(card); }
      gap.remove(); card.classList.remove('gift-lifted');
      for (const key of ['width','top','left']) card.style.removeProperty(key);
      if (drop) commit(list, previous); else busy = false;
    }
    handle.onpointermove = e => { if (e.pointerId === event.pointerId) y = e.clientY; };
    handle.onpointerup = e => { if (e.pointerId === event.pointerId) { y=e.clientY; finish(true); } };
    handle.onlostpointercapture = handle.onpointercancel = () => finish(false);
    window.addEventListener('keydown', escape); frame = requestAnimationFrame(tick);
  };
  return handle;
}
