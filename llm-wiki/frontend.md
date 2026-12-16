# UI, Save и photo regressions

## Редактор и UX

Карточкообразный composer: фото слева, inline Title/Price/Description в content
column, Add/Save справа. Важна верхняя линия фото/title/actions на desktop/mobile.
Files/Paste занимают одинаковые половины, без скачка border/focus geometry.
Links: URL+Enter -> badge, input очищается/сужается; badge редактируется,
Delete удаляет focused badge, Backspace в пустом input возвращает последний URL.
Валидный незавершённый link включается в Add/Save. Максимум20 links.

Фото можно добавлять порциями, drag/touch/keyboard reorder; first=cover.
Trash на miniature — hover/focus, touch focus. Cancel не применяет несохранённые
изменения. Поздний clipboard/picker async result после Cancel игнорируется.
Clipboard API только после explicit Paste; keyboard Ctrl+V/⌘V fallback не требует
чтения буфера на page load. В тестах clipboard полностью mock, не системный.

Floating activity island: слева по центру, stage/progress/bytes/count/elapsed,
Stop/errors, затем check/autohide. Decorative surface `pointer-events:none`:
невидимая большая hit-area раньше могла перекрывать карточки. Controls остаются
интерактивными. Reduced motion — статичное feedback, без обязательной анимации.
Нет постоянных Gift added/updated/deleted success banners.

## Save и retries

- Create request UUID защищает и lost initial response; photo UUID защищает upload.
- Все photo upload requests стартуют сразу: старого трёх-worker application cap нет.
  Это не обещание бесконечной аппаратной concurrency браузера/Sharp/S3.
- Stop aborts browser requests, сохраняет форму/файлы для retry; сервер мог успеть
  commit/persist. Stop НЕ rollback.
- Retry reconcile по persisted server IDs; не дублировать уже сохранённые фото.
- Metadata-only Save с неизменёнными13 фото — один item PATCH, без uploads,
  gallery PATCH/deletes, account/list reload. Ответ обновляет только нужную card.
- Gallery order/deletion write только при реальном изменении, не на каждый Save.
- Ошибка не должна сбрасывать draft или скрывать частично сохранённое состояние.

## Gallery loading

Не ставить выбранный bitmap на экран до правильного load/decode. Старый bitmap
может оставаться в img при src swap и создавать ощущение одинаковых slides.
Preview preloader и generation guards скрывают stale image, показывают loading,
предлагают Retry. Arrow navigation работает и во время загрузки через figure focus.

Первые3 covers high priority. Четыре background preview jobs — это read prefetch
scheduler, НЕ лимит photo uploads. Idle и IntersectionObserver(+600px) прогревают
остальные gallery previews. Явно выбранный slide приоритетнее idle/offscreen cover.
Native browser lazy-image heuristics не должны блокировать выбранную фотографию.
WebKit stationary-pointer guard нужен: синтетический pointermove после focus/layout
не должен сбрасывать keyboard-selected slide обратно на hover segment.

## Full uncropped zoom

В карточке crop допустим. Для medium-zoom нужен настоящий intrinsic-ratio source
rectangle, иначе clone наследует crop/object-fit и часть фото остаётся обрезанной.
`prepareZoomSource`/`restoreZoomSource` временно меняют source geometry без reflow
карточки; размеры master могут отличаться от preview. Full master грузится только
по запросу zoom; после close возвращается cropped preview.

Сначала load, затем decode. Firefox мог успешно разрешить decode для старого
bitmap после изменения src: одного `await image.decode()` без load/error guards
недостаточно. Проверять source/connection/pending generation; Escape отменяет
отложенное открытие, а не обязан физически остановить network fetch.

Важные последние fixes:
- Escape очищает loading-original UI у pending request.
- `zoomLoadingRequests` WeakMap связывает feedback с request конкретной figure:
  завершение старого запроса не должно удалять индикатор нового и не должно
  оставлять старую карточку в eternal Loading original.
- Keyboard Enter zoom targets selected photo, не устаревший cover.

## Что проверять при изменении

Portrait/landscape edge markers видны полностью в zoom; preview снова cropped после
close. Delayed preview/master, Escape before completion, rapid slide changes,
second gallery while first master pending; source errors/Retry; touch swipe vs
accidental click; Left/Right при loading; WebKit stationary pointer; mobile320px,
412px и desktop; reduced motion; metadata-only network budget; late Cancel.

Изолированный Playwright покрывает4 профиля: desktop Chromium/Firefox,
mobile Chromium/WebKit. Snapshot1e5e35b:40scenarios ×4 =160checks.

До 600px карточки и редактор используют общие адаптивные колонки; на touch удаление фото доступно без hover. Playwright проверяет геометрию на 320–768px.

На экранах до 600px галерея карточки квадратная независимо от длины описания: object-fit:contain показывает фото целиком. На desktop сохраняется полноразмерная по высоте карточки обложка.

Согласованный вариант B заменил квадратное превью: до 600px у карточек с фото первый ряд занимает галерея 16:9 целиком (contain), ниже текст и бронь. Редактор не изменён.

На своей странице до 600px форма открывается кнопкой ＋ Add рядом с аватаром или через Edit. Используется native dialog 88dvh с той же формой и upload/retry; Add link коммитит URL без Enter.

Владелец не ставит и не снимает бронь своего подарка (API: 403). Только ему API передаёт reserved_by для занятых подарков. В карточке имя появляется по hover/focus или тапу; Escape и нажатие снаружи закрывают подсказку.

Мобильный островок использует общий #save-progress: сверху, детали загрузки раскрываются тапом; desktop остаётся слева. Шторка использует реальные поля, SVG-кнопки и badges основного сайта, плюсик подтверждает ссылку.

Гость: после успешного reserve браузер запоминает введённое имя в localStorage и предлагает его при следующей брони. Подтверждение обязательно; release и аккаунты не используют эту подсказку.

Закрытие мобильной панели (×/Escape) скрывает, но не очищает текущую форму до перезагрузки. Поле Link и + образуют единый контрол. При вводе ошибка отмечена обводкой, при подтверждении — через Dynamic Island. Поля используют placeholders без дублирующих подписей. Многострочная вставка учитывает выделение и при ошибке не заменяет исходный ввод. Picker и drop отбрасывают неподдерживаемые MIME до создания превью.
На телефоне при открытии Add/Edit фокус остаётся в шапке sheet, клавиатура появляется только при выборе поля. Короткий вход панели отключается при reduced motion.

Dynamic Island: только активное сохранение показывает spinner. Для текстовых уведомлений `showNotice(message, {duration, source})`: без duration закрывается вручную, ошибка ссылки исчезает через 3,5 с.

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
