import assert from 'node:assert/strict';

export async function assertContextPanelHeader(evaluate, toolbarSelector, title) {
  const layout = await evaluate(`(async () => {
    const panel = document.querySelector('[data-slot=context-panel]');
    const header = panel.querySelector('header');
    await Promise.all(panel.getAnimations().map(animation => animation.finished));
    const main = document.querySelector(${JSON.stringify(toolbarSelector)}).getBoundingClientRect();
    const tool = header.getBoundingClientRect();
    const rail = document.querySelector('[data-slot=right-context-toolbar]').getBoundingClientRect();
    const style = getComputedStyle(header);
    return {
      title: header.querySelector('h2').textContent.trim(),
      mainGap: panel.getBoundingClientRect().left - main.right,
      railGap: rail.left - tool.right,
      topOffset: tool.top - main.top,
      bottomOffset: tool.bottom - main.bottom,
      height: tool.height,
      radius: style.borderRadius,
      background: style.backgroundImage,
      divider: style.borderBottomWidth,
    };
  })()`);
  assert.deepEqual(layout, {
    title, mainGap: 0, railGap: 0, topOffset: 0, bottomOffset: 0,
    height: 40, radius: '0px', background: 'none', divider: '1px',
  }, `${title} must align with the workspace toolbar and meet both dividers`);
}

// Check the reading column against its own pane, excluding the sidebar and scrollbar.
export async function assertCenteredContent(evaluate, selector) {
  const layout = await evaluate(`(() => {
    const content = document.querySelector(${JSON.stringify(selector)});
    if (!content) return null;
    const pane = content.parentElement;
    const start = pane.getBoundingClientRect().left + pane.clientLeft;
    const box = content.getBoundingClientRect();
    return {
      left: box.left - start,
      right: start + pane.clientWidth - box.right,
      width: box.width,
      limit: parseFloat(getComputedStyle(content).maxInlineSize),
    };
  })()`);
  assert.ok(layout, `Missing content: ${selector}`);
  assert.equal(layout.width, layout.limit, `${selector} must reach its width limit on wide screens`);
  assert.ok(layout.left > 0 && Math.abs(layout.left - layout.right) <= 1,
    `${selector} must be centered in its pane: ${JSON.stringify(layout)}`);
}
