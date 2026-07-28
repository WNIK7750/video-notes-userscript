# Exported Notes Layout and Collapse Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the exported HTML note column match the left content height, scroll independently on desktop, and support accessible per-note and all-note collapsing.

**Architecture:** Keep the existing single-file userscript and generated standalone HTML architecture. Add a small export-runtime layout controller driven by `ResizeObserver`, plus an in-memory collapsed-ID map used only by the exported page renderer. Inline SVG icons follow Lucide’s 24px stroke language and remain embedded so exported files work offline.

**Tech Stack:** Vanilla JavaScript ES5-compatible runtime style, generated HTML/CSS, Node.js `node:test`, Playwright for temporary browser QA, inline SVG.

## Global Constraints

- Scope is limited to the independent exported HTML; do not change the floating panel or focus mode.
- Desktop breakpoint remains exactly `800px`.
- The left `.vid-col` is the only source of desktop main-region height.
- Collapse state is session-only and must not enter note JSON or saved HTML state.
- No CDN, runtime package, framework, or npm dependency may be added.
- Mobile layout uses natural page scrolling rather than a nested note-list scroller.
- Every icon-only button must have `type="button"`, `aria-label`, `title`, and an `aria-hidden="true"` SVG.
- Continue the existing neutral black, white, and gray visual language.

---

## File Map

- Modify `video-notes.user.js`: generated export CSS, generated export markup, height controller, collapsed state, card renderer, icon buttons, and version.
- Modify `tests/userscript-core.test.cjs`: static export-runtime regression contracts and version assertion.
- Modify `README.md`: exported HTML behavior and current version.
- Modify `CHANGELOG.md`: release notes for the new layout and collapse behavior.
- Modify `package.json`: version alignment.
- Create `THIRD_PARTY_NOTICES.md`: Lucide ISC notice for embedded SVG paths.
- Do not create committed screenshots, Playwright traces, or temporary QA scripts.

---

### Task 1: Desktop note-column height and scrolling contract

**Files:**
- Modify: `tests/userscript-core.test.cjs`
- Modify: `video-notes.user.js` in `exportHtml()` CSS and `scriptLines`

**Interfaces:**
- Consumes: generated elements `.main`, `.vid-col`, `.note-col`, `.note-hd`, and `.note-list`.
- Produces: `syncColumnHeight(): void` and `setupColumnHeight(): void` inside the exported-page runtime.

- [ ] **Step 1: Write the failing regression test**

Add after `const exportRuntime = runtimeLines.join('\n');`:

```js
assert.match(exportRuntime, /function syncColumnHeight\(\)/, '导出页应同步左右栏高度');
assert.match(exportRuntime, /new ResizeObserver\(syncColumnHeight\)/, '导出页应监听左栏尺寸变化');
assert.match(exportRuntime, /matchMedia\("\\(max-width:800px\\)"\)/, '移动端应取消固定栏高');
assert.match(source, /\.note-list\{[^}]*overflow-y:auto[^}]*scrollbar-gutter:stable/, '笔记列表应提供稳定滚动条');
assert.match(source, /overscroll-behavior:contain/, '笔记滚动不应带动整个页面');
```

- [ ] **Step 2: Run the focused test and verify RED**

Run:

```powershell
node --test tests/userscript-core.test.cjs
```

Expected: FAIL on `function syncColumnHeight()` because the controller does not exist.

- [ ] **Step 3: Add the desktop and mobile CSS contract**

Replace the export layout rules with:

```js
'.main{display:flex;flex-direction:column;align-items:stretch}',
'@media(min-width:801px){.main{flex-direction:row;align-items:flex-start}.note-col{height:var(--vn-note-col-height,auto);max-height:var(--vn-note-col-height,none);overflow:hidden}}',
'.vid-col{flex:1;min-width:0;display:flex;flex-direction:column}',
'.note-col{width:420px;flex-shrink:0;display:flex;flex-direction:column;border-left:1px solid #f3f4f6}',
'@media(max-width:800px){.note-col{width:100%;height:auto!important;max-height:none!important;overflow:visible;border-left:none;border-top:1px solid #f3f4f6}.note-list{overflow:visible!important}}',
'.note-list{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;padding:16px 20px}',
```

Keep the existing scrollbar colors and add:

```js
'.note-list{scrollbar-width:thin;scrollbar-color:#d1d5db transparent}',
```

- [ ] **Step 4: Add exported-page element references**

Extend the generated runtime references:

```js
'var vc=document.querySelector(".vid-col"),nc=document.querySelector(".note-col");',
```

- [ ] **Step 5: Implement the height controller**

Add to `scriptLines` before player setup:

```js
'function syncColumnHeight(){if(!vc||!nc)return;if(window.matchMedia&&window.matchMedia("(max-width:800px)").matches){nc.style.removeProperty("--vn-note-col-height");return}var h=Math.ceil(vc.getBoundingClientRect().height);if(h>0)nc.style.setProperty("--vn-note-col-height",h+"px")}',
'function setupColumnHeight(){syncColumnHeight();if(window.ResizeObserver){var ro=new ResizeObserver(syncColumnHeight);ro.observe(vc)}window.addEventListener("resize",syncColumnHeight)}',
```

Call it after initial `render()`:

```js
'setupColumnHeight();',
```

`ResizeObserver` will cover textarea drag-resizing because `.vid-col` changes size.

- [ ] **Step 6: Run the focused test and verify GREEN**

Run:

```powershell
node --test tests/userscript-core.test.cjs
```

Expected: PASS.

- [ ] **Step 7: Commit the independently testable layout change**

```powershell
git add video-notes.user.js tests/userscript-core.test.cjs
git commit -m "fix: constrain exported note column height"
```

---

### Task 2: Collapse-state and icon-button regression contract

**Files:**
- Modify: `tests/userscript-core.test.cjs`
- Modify: `video-notes.user.js` in exported-page markup, CSS, and `scriptLines`

**Interfaces:**
- Consumes: note objects with stable `id`, `timestamp`, and `content`.
- Produces:
  - `collapsedNotes: Record<string, boolean>`
  - `makeIconButton(className: string, label: string, iconName: string): HTMLButtonElement`
  - `toggleCard(card: HTMLElement): void`
  - `toggleAllCards(): void`
  - `syncCollapseAllButton(): void`

- [ ] **Step 1: Write the failing collapse regression tests**

Add after the layout assertions:

```js
assert.match(exportRuntime, /var collapsedNotes=Object\.create\(null\)/, '折叠状态应只保存在运行时');
assert.match(exportRuntime, /function makeIconButton\(/, '导出页应创建统一图标按钮');
assert.match(exportRuntime, /function toggleCard\(/, '导出页应支持单条折叠');
assert.match(exportRuntime, /function toggleAllCards\(/, '导出页应支持全部折叠');
assert.match(exportRuntime, /aria-label/, '图标按钮应提供无障碍名称');
assert.match(exportRuntime, /classList\.toggle\("is-collapsed"/, '卡片应切换折叠类');
assert.match(source, /id="collapseAllBtn"/, '全部笔记标题栏应包含一键折叠按钮');
assert.match(source, /text-overflow:ellipsis/, '折叠摘要应使用单行省略');
assert.doesNotMatch(exportRuntime, /JSON\.stringify\(collapsedNotes\)/, '折叠状态不得写入保存文件');
```

- [ ] **Step 2: Run the focused test and verify RED**

Run:

```powershell
node --test tests/userscript-core.test.cjs
```

Expected: FAIL on `collapsedNotes` because collapse state is not implemented.

- [ ] **Step 3: Add the title-bar control**

Change the note header markup to:

```html
<div class="note-hd">
  <h2>全部笔记</h2>
  <div class="note-tools">
    <span class="badge" id="badge">X 条</span>
    <button class="collapse-all" id="collapseAllBtn" type="button" aria-label="折叠全部笔记" title="折叠全部笔记">
      <span data-icon></span><span data-label>一键折叠</span>
    </button>
  </div>
</div>
```

The source remains assembled as a JavaScript string but must produce this exact DOM.

- [ ] **Step 4: Add the card-grid and button CSS**

Replace the existing card/header/action rules with:

```js
'.note-tools{display:flex;align-items:center;gap:8px}',
'.collapse-all{min-height:32px;padding:5px 10px;display:inline-flex;align-items:center;gap:5px;border:1px solid #e5e7eb;border-radius:999px;background:#fff;color:#4b5563;cursor:pointer;font-size:12px;white-space:nowrap}',
'.collapse-all:hover,.collapse-all:focus-visible{background:#f3f4f6;color:#111827}',
'.collapse-all:disabled{opacity:.45;cursor:not-allowed}',
'.ncard{display:grid;grid-template-columns:auto minmax(0,1fr) auto;grid-template-rows:auto auto;align-items:start;gap:8px 10px;border:1px solid #f3f4f6;border-radius:12px;padding:14px;margin-bottom:10px;background:#fff;transition:border-color .15s,background .15s;position:relative}',
'.ncard-ts{grid-column:1;grid-row:1}',
'.ncard-act{grid-column:3;grid-row:1;display:flex;gap:4px}',
'.ncard-body{grid-column:1/-1;grid-row:2;font-size:13px;color:#374151;line-height:1.7;padding-left:8px;word-break:break-word;cursor:text}',
'.ncard.is-collapsed{align-items:center;padding-top:10px;padding-bottom:10px}',
'.ncard.is-collapsed .ncard-ts{grid-column:1;grid-row:1}',
'.ncard.is-collapsed .ncard-body{grid-column:2;grid-row:1;min-width:0;padding-left:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.4}',
'.ncard.is-collapsed .ncard-act{grid-column:3;grid-row:1}',
'.icon-btn{width:32px;height:32px;padding:0;display:inline-flex;align-items:center;justify-content:center;border:1px solid transparent;border-radius:8px;background:transparent;color:#6b7280;cursor:pointer}',
'.icon-btn:hover,.icon-btn:focus-visible{background:#f3f4f6;color:#111827;border-color:#e5e7eb}',
'.icon-btn.ncard-del:hover,.icon-btn.ncard-del:focus-visible{background:#fef2f2;color:#b91c1c;border-color:#fecaca}',
'.icon-btn svg,.collapse-all svg{width:16px;height:16px;display:block;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}',
'.ncard-edit-area{grid-column:1/-1;grid-row:2;margin-top:4px}',
'@media print{.ncard{display:block}.ncard-body{display:block!important;white-space:normal!important;overflow:visible!important}.collapse-all{display:none!important}}',
```

- [ ] **Step 5: Define the inline icon registry**

Add to the runtime:

```js
'var ICONS={collapse:"<svg viewBox=\\"0 0 24 24\\" aria-hidden=\\"true\\"><path d=\\"m18 15-6-6-6 6\\"/></svg>",expand:"<svg viewBox=\\"0 0 24 24\\" aria-hidden=\\"true\\"><path d=\\"m6 9 6 6 6-6\\"/></svg>",edit:"<svg viewBox=\\"0 0 24 24\\" aria-hidden=\\"true\\"><path d=\\"M12 20h9\\"/><path d=\\"M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z\\"/></svg>",delete:"<svg viewBox=\\"0 0 24 24\\" aria-hidden=\\"true\\"><path d=\\"M3 6h18\\"/><path d=\\"M8 6V4h8v2\\"/><path d=\\"M19 6l-1 14H6L5 6\\"/><path d=\\"M10 11v5M14 11v5\\"/></svg>"};',
```

These are embedded strings and never load a remote asset.

- [ ] **Step 6: Implement button creation and state helpers**

Add:

```js
'var collapsedNotes=Object.create(null),cab=$("collapseAllBtn");',
'function makeIconButton(className,label,iconName){var b=document.createElement("button");b.type="button";b.className="icon-btn "+className;b.setAttribute("aria-label",label);b.title=label;b.innerHTML=ICONS[iconName]||"";return b}',
'function isCollapsed(id){return collapsedNotes[id]===true}',
'function syncCollapseAllButton(){if(!cab)return;var all=D.length>0&&D.every(function(n){return isCollapsed(n.id)});cab.disabled=D.length===0;cab.setAttribute("aria-label",all?"展开全部笔记":"折叠全部笔记");cab.title=all?"展开全部笔记":"折叠全部笔记";var icon=cab.querySelector("[data-icon]"),label=cab.querySelector("[data-label]");if(icon)icon.innerHTML=ICONS[all?"expand":"collapse"];if(label)label.textContent=all?"全部展开":"一键折叠"}',
```

- [ ] **Step 7: Replace the card renderer**

For each note:

```js
var c = document.createElement('div');
c.className = 'ncard';
c.classList.toggle('is-collapsed', isCollapsed(n.id));
c.dataset.id = n.id;
c.dataset.ts = n.timestamp;

var ts = document.createElement('button');
ts.type = 'button';
ts.className = 'ncard-ts';
ts.dataset.ts = n.timestamp;
ts.textContent = (i + 1) + ' · ' + F(n.timestamp);

var body = document.createElement('div');
body.className = 'ncard-body';
body.textContent = n.content;

var acts = document.createElement('div');
acts.className = 'ncard-act';
var fold = makeIconButton('ncard-fold', isCollapsed(n.id) ? '展开笔记' : '折叠笔记', isCollapsed(n.id) ? 'expand' : 'collapse');
var edit = makeIconButton('ncard-edit', '编辑笔记', 'edit');
var del = makeIconButton('ncard-del', '删除笔记', 'delete');
acts.appendChild(fold);
acts.appendChild(edit);
acts.appendChild(del);

c.appendChild(ts);
c.appendChild(body);
c.appendChild(acts);
nl.appendChild(c);
```

End `render()` with:

```js
bindCards();
syncCollapseAllButton();
drawDots();
syncColumnHeight();
```

- [ ] **Step 8: Implement single and all collapse handlers**

Add:

```js
'function toggleCard(card){var id=card&&card.dataset.id;if(!id)return;collapsedNotes[id]=!isCollapsed(id);card.classList.toggle("is-collapsed",isCollapsed(id));var b=card.querySelector(".ncard-fold");if(b){var label=isCollapsed(id)?"展开笔记":"折叠笔记";b.setAttribute("aria-label",label);b.title=label;b.innerHTML=ICONS[isCollapsed(id)?"expand":"collapse"]}syncCollapseAllButton()}',
'function toggleAllCards(){var all=D.length>0&&D.every(function(n){return isCollapsed(n.id)});D.forEach(function(n){if(all)delete collapsedNotes[n.id];else collapsedNotes[n.id]=true});render()}',
```

Extend `bindCards()`:

```js
nl.querySelectorAll('.ncard-fold').forEach(function(btn) {
  btn.onclick = function() { toggleCard(btn.closest('.ncard')); };
});
```

Bind the header button once:

```js
'if(cab)cab.onclick=toggleAllCards;',
```

- [ ] **Step 9: Preserve state through editing and clear it on deletion**

At edit start:

```js
var wasCollapsed = isCollapsed(card.dataset.id);
card.classList.remove('is-collapsed');
```

On save, `render()` restores the runtime state. On cancel:

```js
area.remove();
body.style.display = '';
card.removeAttribute('data-editing');
card.classList.toggle('is-collapsed', wasCollapsed);
```

In `delCard()` before `render()`:

```js
delete collapsedNotes[card.dataset.id];
```

Do not add collapsed state to `D`, `vn-data`, JSON backup, or `saveAll()`.

- [ ] **Step 10: Run the focused test and verify GREEN**

Run:

```powershell
node --test tests/userscript-core.test.cjs
```

Expected: PASS.

- [ ] **Step 11: Commit the independently testable interaction change**

```powershell
git add video-notes.user.js tests/userscript-core.test.cjs
git commit -m "feat: add exported note collapse controls"
```

---

### Task 3: Browser QA for layout, scrolling, collapse, and mobile

**Files:**
- Do not commit QA artifacts.
- Use the bundled Playwright runtime and save screenshots under the thread visualization directory or OS temporary directory.

**Interfaces:**
- Consumes: generated export runtime from `video-notes.user.js`.
- Produces: measured browser evidence only; no product API.

- [ ] **Step 1: Build a temporary exported-page fixture**

Use Node to extract `scriptLines` exactly as `tests/userscript-core.test.cjs` does. Build a fixture with:

```js
const notes = Array.from({ length: 12 }, (_, index) => ({
  id: `note-${index + 1}`,
  timestamp: index * 20,
  content: `第 ${index + 1} 条长笔记 ` + '用于验证右栏滚动与单行折叠预览。'.repeat(8),
  createdAt: new Date(2026, 6, 28, 12, index).toISOString()
}));
```

The fixture must include `.vid-col`, `.note-col`, all required runtime IDs, and a native `<video>` placeholder. Do not write the fixture into the repository.

- [ ] **Step 2: Verify desktop height and scrolling**

At a `1440×900` viewport, assert:

```js
const measurements = await page.evaluate(() => {
  const left = document.querySelector('.vid-col').getBoundingClientRect();
  const right = document.querySelector('.note-col').getBoundingClientRect();
  const list = document.querySelector('.note-list');
  return {
    heightDelta: Math.abs(left.height - right.height),
    scrollable: list.scrollHeight > list.clientHeight,
    before: list.scrollTop
  };
});
assert.ok(measurements.heightDelta <= 1);
assert.equal(measurements.scrollable, true);
await page.locator('.note-list').hover();
await page.mouse.wheel(0, 500);
await page.waitForTimeout(100);
assert.ok(await page.locator('.note-list').evaluate(el => el.scrollTop > 0));
```

- [ ] **Step 3: Verify per-note collapse**

Click the first button with accessible name `折叠笔记`, then assert:

```js
await expect(page.locator('.ncard').first()).toHaveClass(/is-collapsed/);
await expect(page.locator('.ncard').first().locator('.ncard-fold')).toHaveAttribute('aria-label', '展开笔记');
const style = await page.locator('.ncard').first().locator('.ncard-body').evaluate(el => ({
  whiteSpace: getComputedStyle(el).whiteSpace,
  overflow: getComputedStyle(el).overflow,
  textOverflow: getComputedStyle(el).textOverflow
}));
assert.deepEqual(style, { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' });
```

- [ ] **Step 4: Verify all-note collapse toggle**

Click `一键折叠` and assert all `.ncard` elements have `is-collapsed`. Then verify the header control contains `全部展开`; click it and assert no card remains collapsed.

- [ ] **Step 5: Verify edit-state restoration and destructive controls**

Collapse the first card, click `编辑笔记`, and assert its edit textarea is visible. Press Escape and assert the card is collapsed again. Verify each card exposes exactly one accessible `折叠笔记` or `展开笔记`, one `编辑笔记`, and one `删除笔记` control.

- [ ] **Step 6: Verify mobile layout**

At `390×844`, assert:

```js
const mobile = await page.evaluate(() => {
  const right = document.querySelector('.note-col');
  const list = document.querySelector('.note-list');
  return {
    rightHeight: getComputedStyle(right).height,
    rightMaxHeight: getComputedStyle(right).maxHeight,
    listOverflow: getComputedStyle(list).overflowY,
    cardOverflow: Array.from(document.querySelectorAll('.ncard')).some(card => card.scrollWidth > card.clientWidth)
  };
});
assert.equal(mobile.rightMaxHeight, 'none');
assert.equal(mobile.listOverflow, 'visible');
assert.equal(mobile.cardOverflow, false);
```

- [ ] **Step 7: Check page identity, content, console, and screenshots**

Verify the title identifies the exported notes page, the DOM is not blank, no framework error overlay exists, and console `error`/`warning` output is empty or explained. Capture one desktop expanded screenshot, one desktop collapsed screenshot, and one mobile screenshot outside the repository.

- [ ] **Step 8: Run the core suite after browser QA**

```powershell
npm.cmd run verify
```

Expected: syntax check passes and all Node tests pass with zero failures.

---

### Task 4: License, version, documentation, and final verification

**Files:**
- Create: `THIRD_PARTY_NOTICES.md`
- Modify: `video-notes.user.js`
- Modify: `tests/userscript-core.test.cjs`
- Modify: `package.json`
- Modify: `README.md`
- Modify: `CHANGELOG.md`

**Interfaces:**
- Consumes: completed and browser-verified exported-page behavior.
- Produces: aligned `5.0.8` release metadata and user-facing documentation.

- [ ] **Step 1: Add the Lucide notice**

Create `THIRD_PARTY_NOTICES.md`:

```markdown
# Third-Party Notices

## Lucide Icons

Selected inline SVG icons are derived from Lucide.

Copyright (c) Lucide Contributors

Licensed under the ISC License:

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
```

- [ ] **Step 2: Bump every version assertion to 5.0.8**

Update:

```text
video-notes.user.js @version
video-notes.user.js VERSION
package.json version
README.md current version
tests/userscript-core.test.cjs version assertion
```

All must equal `5.0.8`.

- [ ] **Step 3: Document the exported-page interaction**

In `README.md`, state:

```markdown
- 桌面端导出页的右侧笔记栏与左侧播放器及操作区等高；超出内容可使用滚轮、触控板或滚动条浏览。
- 支持单条折叠和“一键折叠”；折叠状态只在当前打开期间有效，重新打开文件后默认全部展开。
- 折叠、编辑和删除使用内联 SVG 图标，导出文件无需联网加载组件库。
```

Add `THIRD_PARTY_NOTICES.md` to the project structure.

- [ ] **Step 4: Add the 5.0.8 changelog entry**

Include:

```markdown
## 5.0.8

- 导出 HTML 的右侧笔记栏改为与左侧内容等高，超出部分使用独立滚动区域。
- 增加单条折叠、“一键折叠”和“全部展开”功能，折叠状态不持久化。
- 将折叠、编辑和删除操作统一为带无障碍名称的内联 SVG 图标按钮。
- 优化移动端布局、打印展开行为和长文本单行预览。
```

- [ ] **Step 5: Run fresh full verification**

Run:

```powershell
npm.cmd run verify
rg -n "5\\.0\\.8|collapseAllBtn|syncColumnHeight|THIRD_PARTY_NOTICES" video-notes.user.js tests/userscript-core.test.cjs README.md CHANGELOG.md package.json THIRD_PARTY_NOTICES.md
git diff --check
git status --short
```

Expected:

- `npm.cmd run verify` exits `0`;
- no stale `5.0.7` version remains outside historical changelog text;
- `git diff --check` emits no whitespace errors;
- status contains only intended product, test, documentation, and notice changes.

- [ ] **Step 6: Commit the release metadata and documentation**

```powershell
git add video-notes.user.js tests/userscript-core.test.cjs package.json README.md CHANGELOG.md THIRD_PARTY_NOTICES.md
git commit -m "docs: release exported note layout improvements"
```

- [ ] **Step 7: Review the complete branch**

Run:

```powershell
git log --oneline -5
git status --short
```

Confirm the working tree is clean and the recent commits correspond to layout, collapse controls, and release documentation.
